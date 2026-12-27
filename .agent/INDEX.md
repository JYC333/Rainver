# Repository Development Context Index

This index routes repository development work. Start with [AGENTS.md](../AGENTS.md)
or [CLAUDE.md](../CLAUDE.md); these files and `.agent/` are not product-runtime
context inputs. See section 9 for the separation.

## 1. Repository Context

Rainver is a space-based, multi-user, agent-first system for personal, family, and small-team
use within a single deployment instance. It has a server backend (PostgreSQL),
a React/Vite frontend (PWA), and a server-authoritative control plane: canonical state, orchestration,
memory (written through the canonical applier under
[ADR 0003](decisions/0003-memory-proposal-flow.md)), and policy/credential
enforcement all live on the server. Agent execution itself runs on one or more **execution hosts** registered to the
control plane — the server host (strictly isolated, bubblewrap sandboxed, the default and only host
in a single-machine deployment) or a personal machine the user owns and has paired (trusted-host mode,
native execution by default; explicit read-only reviews can use a verified Linux
namespace). See
[decisions/0016-control-plane-execution-hosts.md](decisions/0016-control-plane-execution-hosts.md) for
the two-tier trust model. The system is not local-first. Only personal Notes have a sync
protocol and offline queue. The workspace UI remains online. Active memory, proposals, credentials, and
deployment remain server-authoritative, and Project Folder operations remain
authoritative to whichever host owns that folder. See
[architecture/LOCAL_FIRST_COMPATIBILITY.md](architecture/LOCAL_FIRST_COMPATIBILITY.md) for the
durable position on this boundary.

**Source of truth hierarchy:**

1. **Code** — evidence of current implementation, not permission to override safety or accepted architectural constraints
2. `server/src/db/schema/` — database schema authoring source
3. `server/migrations/` — generated/applied database SQL artifacts
4. `server/src/` — backend implementation, including the active gateway route registry and modules
5. `packages/protocol/src/` — shared public DTOs and wire contracts
6. `apps/web/src/modules/registry.ts` — active frontend modules and nav items
7. `.agent/BOUNDARIES.md` — architectural invariants; load for any structural change
8. `.agent/decisions/` — accepted architectural decisions

Node-only shared workspace helpers live in their owning package (for example
`packages/folder-read/src/` and `packages/outbound-guard/src/`; `packages/reader-document/src/`
is browser-safe shared Reader document logic); they are not
browser-safe protocol contracts.

Docs in `.agent/architecture/` describe **current state**, not target-state speculation. Temporary
reports in `.agent/reports/` are not source of truth and should be deleted after consolidation.

---

## 2. Start Here

| What you need | Link |
|---|---|
| Implemented Runtime Context architecture and decision record | [architecture/MEMORY_CONTEXT_RUNTIME.md](architecture/MEMORY_CONTEXT_RUNTIME.md) · [modules/runtime-context.md](modules/runtime-context.md) · [decisions/0014-unified-runtime-context-engine.md](decisions/0014-unified-runtime-context-engine.md) |
| Security and access boundary reference | [architecture/SECURITY_AND_ACCESS_BOUNDARIES.md](architecture/SECURITY_AND_ACCESS_BOUNDARIES.md) |
| How a conversation is stored and how an Agent's turn is read back (message tree, turn projection, the four states) | [architecture/CONVERSATION.md](architecture/CONVERSATION.md) |
| Reuse / dependency policy and the canonical mechanism index (load before building anything substantial) | [architecture/REUSE_AND_DEPENDENCY_POLICY.md](architecture/REUSE_AND_DEPENDENCY_POLICY.md) |
| Test layer and product invariant philosophy | [architecture/TESTING_STRATEGY.md](architecture/TESTING_STRATEGY.md) |
| Local-first compatibility position | [architecture/LOCAL_FIRST_COMPATIBILITY.md](architecture/LOCAL_FIRST_COMPATIBILITY.md) |
| Architectural invariants (load before structural changes) | [BOUNDARIES.md](BOUNDARIES.md) |
| Layer map and cross-cutting concerns | [ARCHITECTURE.md](ARCHITECTURE.md) |
| Foundations | [ROADMAP.md](ROADMAP.md) |
| How to run, test, and build | [COMMANDS.md](COMMANDS.md) |
| Practical gotchas | [WORKING_TIPS.md](WORKING_TIPS.md) |
| Repository-wide product and domain glossary | [GLOSSARY.md](GLOSSARY.md) |
| Runtime and extension terminology | [architecture/GLOSSARY.md](architecture/GLOSSARY.md) |

---

## 3. Architecture Map

### Product Model

| Doc | What it covers |
|---|---|
| [architecture/PRODUCT_AND_BOUNDARIES.md](architecture/PRODUCT_AND_BOUNDARIES.md) | Product identity, current enforcement points, architecture fitness checks |
| [architecture/PROJECTS.md](architecture/PROJECTS.md) | Current Project and Project Folder ownership, Project kernel, modes, lifecycle, and information flow |
| [architecture/PRODUCT_ACCEPTANCE.md](architecture/PRODUCT_ACCEPTANCE.md) | Deterministic gate, manual Project acceptance procedure, evidence requirements, and opt-in real integration smoke |
| [architecture/NON_GOALS_AND_DISABLED_SURFACES.md](architecture/NON_GOALS_AND_DISABLED_SURFACES.md) | Disabled surfaces, allowed surfaces, non-goals |
| [architecture/ROADMAP_AND_FUTURE_RISKS.md](architecture/ROADMAP_AND_FUTURE_RISKS.md) | Current-state source pointers; unimplemented ideas live in plans/unimplemented-from-guides.md |
| [architecture/CAPABILITY_WORKFLOW_SKILL_SYSTEM.md](architecture/CAPABILITY_WORKFLOW_SKILL_SYSTEM.md) | Original Skill library, Tool authority, enforced Workflows and governed package Delivery |
| [architecture/CONTEXT_AND_RETRIEVAL_LAYER.md](architecture/CONTEXT_AND_RETRIEVAL_LAYER.md) | Current-state architecture for knowledge retrieval + the context layer: engine/adapter boundary, recall arms (exact/lexical/multi-hop graph/vector+ANN, max-pool, RRF, intent ranking), gated LLM stages (rerank/rewrite/synthesis), Context Brief + gap analysis, maintenance scans, explicit artifact-backed context attachments, Context Ops read models/page, egress governance, agent tool surface, invariants, Object Schema Registry/object schema implementation, and source-of-truth boundaries |
| [architecture/PROJECT_RESEARCH_CALLS.md](architecture/PROJECT_RESEARCH_CALLS.md) | Current Research call binding, attempt reconciliation and explicit Inquiry result assessment |
| [architecture/INQUIRY_PROBLEM_ENGINE.md](architecture/INQUIRY_PROBLEM_ENGINE.md) | Implemented Inquiry problem-method projection, work/round commands, cognitive separation and compensation; remaining cross-domain work stays phased |
| [architecture/PROBLEM_ENGINE_UPGRADE.md](architecture/PROBLEM_ENGINE_UPGRADE.md) | One-time new-model cutover and static history archives; no runtime legacy adapters |
| [architecture/PROBLEM_ENGINE_ACCEPTANCE.md](architecture/PROBLEM_ENGINE_ACCEPTANCE.md) | Cross-domain twelve-scenario evidence map, API/tool usage and bounded Artifact graph/visual acceptance limits |
| [architecture/PROJECT_WORK.md](architecture/PROJECT_WORK.md) | Current-state Project advancement: Inquiry method/round and Task Board separation, the append-only work event stream and its single writer, Run settlement, and who a held Task interrupts |
| [architecture/ONTOLOGY.md](architecture/ONTOLOGY.md) | Current-state ontology layer: Entity registry and Interfaces, which domains join the ontology and why, `space_objects` root contract, link-type endpoints and per-edge governance, the single write path and its guards |
| [architecture/CLAIM_FACT_ATOM_MODEL.md](architecture/CLAIM_FACT_ATOM_MODEL.md) | Current-state model for `space_objects`, global claims/facts/takes, claim evidence, claim relations, and FK-backed `object_relations` |
| [../docs/PROJECT_READING_ACCEPTANCE.md](../docs/PROJECT_READING_ACCEPTANCE.md) | Project Reading A1–A12 evidence map, synthetic corpus and unassessed Q1 human rubric |
| [architecture/READING_METHODS.md](architecture/READING_METHODS.md) | Versioned Reading investigation, private canonical two-Run comparisons, method workspace, approval and rollback |
| [architecture/SOURCE_MATERIAL_PROCESSING.md](architecture/SOURCE_MATERIAL_PROCESSING.md) | Unified material submission, new and saved-link preparation, Source-owner retention review, shared document writer and Reader progress |
| [architecture/SOURCE_GOALS.md](architecture/SOURCE_GOALS.md) | Goal collection backend: versions, preview/start, Agent-bound repair, quotas, cursor/coverage and acceptance limits |
| [architecture/SOURCE_CONNECTOR_CONSENT.md](architecture/SOURCE_CONNECTOR_CONSENT.md) | Source/connector consent and policy: owner/subject/readers/agents, egress class, retention, trust, proposal-gated derived writes |
| [architecture/LOCAL_FIRST_COMPATIBILITY.md](architecture/LOCAL_FIRST_COMPATIBILITY.md) | Data classification, offline write rules, sync schema guidelines |

### Security and Access Boundaries

| Doc | What it covers |
|---|---|
| [architecture/SECURITY_AND_ACCESS_BOUNDARIES.md](architecture/SECURITY_AND_ACCESS_BOUNDARIES.md) | Auth boundary, space isolation, object visibility, session/task/activity policy, cross-space exceptions, credential secrecy, dogfooding readiness |
| [architecture/CREDENTIAL_STORAGE.md](architecture/CREDENTIAL_STORAGE.md) | How secrets are stored at rest: ModelProvider API keys (AES-256-GCM + disk master key + `secret_ref`) vs CLI login state; runtime resolution; ADR 0008 channel isolation |
| [architecture/POLICY_ENFORCEMENT_INVENTORY.md](architecture/POLICY_ENFORCEMENT_INVENTORY.md) | All current policy enforcement points; enforcement status per class |

### Backend Domains

| Doc | What it covers |
|---|---|
| [architecture/MODULES.md](architecture/MODULES.md) | Current backend module map, support packages, ownership, registries, facades |
| [architecture/MODULE_DEVELOPMENT_GUIDE.md](architecture/MODULE_DEVELOPMENT_GUIDE.md) | How to add/change backend modules and extension hooks |
| [architecture/REUSE_AND_DEPENDENCY_POLICY.md](architecture/REUSE_AND_DEPENDENCY_POLICY.md) | Mandatory pre-implementation search, reuse ladder, third-party evaluation, canonical mechanism index, parallel-implementation rule, custom-build exception |
| [architecture/DATABASE_AND_TRANSACTIONS.md](architecture/DATABASE_AND_TRANSACTIONS.md) | UnitOfWork, transaction ownership, external call boundary, PostgreSQL rules |
| [architecture/DATA_AUTHORITY_MATRIX.md](architecture/DATA_AUTHORITY_MATRIX.md) | Cross-domain data authorities, canonical writers, and read-model boundaries |
| [architecture/MEMORY_MODEL.md](architecture/MEMORY_MODEL.md) | Memory scopes, visibility, access control |
| [architecture/MEMORY_MAINTENANCE.md](architecture/MEMORY_MAINTENANCE.md) | Current Memory maintenance scan, report/packet, durable job, scheduler, and first UI surface |
| [architecture/PROPOSALS.md](architecture/PROPOSALS.md) | Proposal types, lifecycle, apply flow |
| [architecture/TASK_BOARD_MODEL.md](architecture/TASK_BOARD_MODEL.md) | Task, Board, TaskRun, TaskArtifact, TaskProposal ORM |
| [architecture/ARTIFACTS.md](architecture/ARTIFACTS.md) | Artifact lifecycle, storage paths, export |
| [architecture/READER.md](architecture/READER.md) | Shared document resolution, annotations, and Reader workspace ownership |
| [architecture/OPERATIONS_AND_SAFETY.md](architecture/OPERATIONS_AND_SAFETY.md) | Backup, restore, lifecycle states, deployment boundary, stop conditions |

### Runtime / Agents / Runs

| Doc | What it covers |
|---|---|
| [architecture/EXECUTION_MODEL.md](architecture/EXECUTION_MODEL.md) | Run, RunStep, Job, Artifact, Proposal, actor identity, credential resolver |
| [architecture/AGENT_RUNTIME_AUTHORITY.md](architecture/AGENT_RUNTIME_AUTHORITY.md) | Design-time AgentVersion versus deployment-time AgentRuntimeProfile authority |
| [architecture/RUNTIME_ADAPTER_STANDARD.md](architecture/RUNTIME_ADAPTER_STANDARD.md) | Runtime adapter contract, isolation, conformance, and lifecycle standard |
| [architecture/RUNS_AND_OUTPUTS.md](architecture/RUNS_AND_OUTPUTS.md) | Run outputs, materialization, boundaries |
| [architecture/VERIFICATION_ENGINE.md](architecture/VERIFICATION_ENGINE.md) | A2 deterministic verification lifecycle, result authority, and deferred verifier types |
| [architecture/PLAN_GRAPH_EXECUTION.md](architecture/PLAN_GRAPH_EXECUTION.md) | Task-first Agent Planning, Plan Nodes, fixed Workflow Execution, bounded approval, scheduling, and reconciliation |
| [architecture/ROUTING.md](architecture/ROUTING.md) | C2 deterministic model–runtime candidate filtering, scoring, fallback, and run stamping |

### Server / Backend

| Doc | What it covers |
|---|---|
| [architecture/PROTOCOL_FOUNDATION.md](architecture/PROTOCOL_FOUNDATION.md) | Contracts-only protocol package |
| [architecture/SERVER_FOUNDATION.md](architecture/SERVER_FOUNDATION.md) | The server service: gateway, route registry, compose wiring |
| [architecture/SERVER_OWNERSHIP.md](architecture/SERVER_OWNERSHIP.md) | Current server ownership and fail-closed gaps |
| [architecture/SERVER_MODULE_CONVENTION.md](architecture/SERVER_MODULE_CONVENTION.md) | Server-owned module structure, route registry, error envelope |
| [architecture/SYSTEM_ACTIONS.md](architecture/SYSTEM_ACTIONS.md) | System action registry, gateway exposure, policy, proposal, grant, idempotency, and audit boundaries |
| [architecture/OPERATION_CORE_ACCEPTANCE.md](architecture/OPERATION_CORE_ACCEPTANCE.md) | Operation core fault/cutover acceptance matrix, permanent test evidence and production approval exclusions |
| [architecture/OPERATION_EXECUTION_CONTRACT.md](architecture/OPERATION_EXECUTION_CONTRACT.md) | Permanent operation execution contract: actor, policy, transaction, idempotency, approval and query invariants |
| [architecture/OFFICIAL_OPTIONAL_MODULES.md](architecture/OFFICIAL_OPTIONAL_MODULES.md) | Official optional-module packaging, enablement, migrations, and host boundaries |

### Memory / Activity / Proposal

| Doc | What it covers |
|---|---|
| [architecture/MEMORY_ACTIVITY_PROVENANCE.md](architecture/MEMORY_ACTIVITY_PROVENANCE.md) | Activity-first capture, provenance chain, trust gate, memory write boundaries |
| [architecture/MEMORY_CONTEXT_RUNTIME.md](architecture/MEMORY_CONTEXT_RUNTIME.md) | Current Memory-to-context runtime assembly, authorization, snapshots, and injection boundaries |
| [architecture/MEMORY_MODEL.md](architecture/MEMORY_MODEL.md) | Memory scopes, visibility, access control |
| [architecture/SHARED_SPACE_MEMORY_ISOLATION.md](architecture/SHARED_SPACE_MEMORY_ISOLATION.md) | Current Memory layers and the shared SQL predicate for HTTP, retrieval, maintenance, and context injection |
| [architecture/PROPOSALS.md](architecture/PROPOSALS.md) | Proposal types, lifecycle, apply flow |
| [architecture/MEMORY_EVOLUTION_PLAN.md](architecture/MEMORY_EVOLUTION_PLAN.md) | Points at current retrieval and maintenance docs; names Memory-quality ideas that are not implemented |
| [architecture/EVOLUTION_SIGNAL_SYSTEM.md](architecture/EVOLUTION_SIGNAL_SYSTEM.md) | Current rule-based evolution signal emitters, target resolution, deduplication, and A2 verification facts |

### Sources / Evidence / Provenance

| Doc | What it covers |
|---|---|
| [architecture/SOURCE_EVIDENCE_FOUNDATION.md](architecture/SOURCE_EVIDENCE_FOUNDATION.md) | Source evidence data model, extraction lifecycle, reader artifacts, and accepted evidence boundaries |
| [architecture/SOURCE_CUSTOM_SOURCE_HANDLERS.md](architecture/SOURCE_CUSTOM_SOURCE_HANDLERS.md) | Custom Source handler registry, configuration, execution, and safety boundaries |
| [architecture/SOURCE_PROVENANCE_MATRIX.md](architecture/SOURCE_PROVENANCE_MATRIX.md) | Source ingestion and derivation provenance requirements by materialization path |

### Project Folder / Sandbox / Artifact

| Doc | What it covers |
|---|---|
| [architecture/ARTIFACTS.md](architecture/ARTIFACTS.md) | Artifact lifecycle, storage paths, export |
| [architecture/EXECUTION_MODEL.md](architecture/EXECUTION_MODEL.md) | Sandbox selection, worktree scope, host namespace, PathPolicy |

### Frontend Information Architecture

The frontend module registry (`apps/web/src/modules/registry.ts`) and shell (`apps/web/src/core/Shell.tsx`)
are source of truth for active nav and routes. For UI decisions, see the module docs below:

| Doc | What it covers |
|---|---|
| [architecture/FRONTEND_INFORMATION_ARCHITECTURE.md](architecture/FRONTEND_INFORMATION_ARCHITECTURE.md) | Frontend role, dogfooding loop, home direction, module visibility, empty-state policy |
| [architecture/MANUAL_ACCEPTANCE_TASK_PLAN_WORKFLOW.md](architecture/MANUAL_ACCEPTANCE_TASK_PLAN_WORKFLOW.md) | Clickable manual acceptance paths for Task planning, Agent Plans, and fixed Workflow Automation |
| [modules/product-shell.md](modules/product-shell.md) | Shell, global rail, scene sidebar, floating capture |
| [architecture/UI_STYLE_GUIDE.md](architecture/UI_STYLE_GUIDE.md) | Rainver UI 2.0 design rules for Web, PWA and bundled plugins. Covers semantic tokens, density, shared controls, interaction states and visual acceptance across pages and devices. |
| [modules/frontend-layout.md](modules/frontend-layout.md) | Rail, scene sidebar, main outlet, mobile tab bar |
| [modules/client-server-protocol.md](modules/client-server-protocol.md) | REST, host WebSocket, turn SSE, personal Notes sync |
| [modules/activity-inbox.md](modules/activity-inbox.md) | Activity inbox UI and quick capture |
| [modules/notifications.md](modules/notifications.md) | Personal connectors, Project notification preferences, and queued iLink delivery |
| [modules/graph-view.md](modules/graph-view.md) | Shared GraphProjection contract, graph renderer boundary, core Graph page, Project graph lens consumption |

### Testing Strategy

| Doc | What it covers |
|---|---|
| [architecture/TESTING_STRATEGY.md](architecture/TESTING_STRATEGY.md) | Test layers, product invariant philosophy, what each layer covers |

---

## 4. Module Map

Load only the module docs relevant to your task.

| Task area | Module doc |
|---|---|
| Space / user / Project Folder data model | [modules/space.md](modules/space.md) |
| Personal and Household Calendar storage, permissions and gateway | [modules/calendar.md](modules/calendar.md) |
| Shared conversation panels, explicit Space and Run controls (`conversation` bundle) | [architecture/CONVERSATION.md](architecture/CONVERSATION.md), [architecture/RUNS_AND_OUTPUTS.md](architecture/RUNS_AND_OUTPUTS.md), [modules/client-server-protocol.md](modules/client-server-protocol.md) |
| Agent profiles, runs, adapters, work projection contracts | [modules/agents.md](modules/agents.md) |
| What any list shows about a conversation (activity, unread, needs action) and its freshness | [modules/agent-attention.md](modules/agent-attention.md#conversation-status) |
| Agent Work personal route (`apps/web/src/modules/agent_work/`), aggregation/SSE, Shell provider, browser delivery, reading state, history and pagination | [modules/agent-attention.md](modules/agent-attention.md) |
| Rooms (project-bound multi-party conversation, agent dispatch) | [modules/rooms.md](modules/rooms.md) |
| Automations (manual and scheduled triggers, project binding) | [modules/automations.md](modules/automations.md) |
| Agent-readable status of every monitoring, schedule and automatic follow-up (`monitoring.status.list`, `server/src/modules/monitoringStatus/`) | [architecture/SYSTEM_ACTIONS.md](architecture/SYSTEM_ACTIONS.md#monitoring-and-schedule-status) |
| Always-on candidate discovery and autonomous execution | [modules/autonomy.md](modules/autonomy.md) |
| Long-term memory | [modules/memory.md](modules/memory.md) |
| Raw input and event capture | [modules/activity.md](modules/activity.md) |
| Activity inbox UI and quick capture | [modules/activity-inbox.md](modules/activity-inbox.md) |
| Source connections, ingestion, extraction, and Project bindings | [modules/sources.md](modules/sources.md) |
| Shared original files: upload, storage, versions, uses, byte serving, quota (`files` bundle) | [modules/files.md](modules/files.md) |
| Sources-derived reading library | [modules/library.md](modules/library.md) |
| Personal and Project information digests | [modules/information-digest.md](modules/information-digest.md) |
| Personal Information Center: cross-Space follows and results, topic relations, same-Space Project supply (`/information`, `/me/information-center/*`) | [modules/information-center.md](modules/information-center.md) |
| Personal assistant and capture | [modules/assistant-capture.md](modules/assistant-capture.md) |
| Memory review UI | [modules/memory-review.md](modules/memory-review.md) |
| Policy and permission engine | [modules/policy.md](modules/policy.md) |
| Proposal / approval system | [modules/proposals.md](modules/proposals.md) |
| Skill library / review / bindings | [modules/skills.md](modules/skills.md) |
| Runtime Context acquisition, planning, delivery, and continuity | [modules/runtime-context.md](modules/runtime-context.md) |
| Execution hosts (control plane + host daemon), pairing, workspace registration, ordinary CLI tools and personal tool accounts | [modules/hosts.md](modules/hosts.md) |
| Imported CLI sessions and thread references | [modules/imported-sessions.md](modules/imported-sessions.md) |
| Project Folder browser / file UI | [modules/project-files.md](modules/project-files.md) |
| Runtime tools / adapter types | [modules/runtime-adapters.md](modules/runtime-adapters.md) |
| Credentials | [modules/credentials.md](modules/credentials.md) |
| Authentication and registration | [modules/auth.md](modules/auth.md) |
| Deployment | [modules/deployment.md](modules/deployment.md) |
| Knowledge Base / knowledge items | [modules/knowledge-base.md](modules/knowledge-base.md) |
| Project work documents (captured decisions organised into numbered Project notes and directories, judged by source) | [modules/project-work-docs.md](modules/project-work-docs.md) |
| Relationships / people and organizations | [modules/relations.md](modules/relations.md) |
| Spaced repetition / cards | [modules/spaced-repetition.md](modules/spaced-repetition.md) |
| Media cards | [modules/media-cards.md](modules/media-cards.md) |
| Graph view / relationship visualization | [modules/graph-view.md](modules/graph-view.md) |
| Sync and conflict model | [modules/sync-and-conflicts.md](modules/sync-and-conflicts.md) |
| Mobile client | [modules/mobile-client.md](modules/mobile-client.md) |
| Server status bar | [modules/server-status.md](modules/server-status.md) |
| Git diff review | [modules/git-diff-review.md](modules/git-diff-review.md) |
| Provider / LLM policy | [modules/provider-policy.md](modules/provider-policy.md) |
| Commercialization | [modules/commercialization.md](modules/commercialization.md) |

---

## 5. Decision Records

ADRs record accepted scope, decisions, rationale, and essential trade-offs.
Keep superseding relationships explicit in both affected records; a later
number alone does not override unrelated decisions. Keep implementation
inventories in architecture and module guides, and pending work in the deferred
register. Update the existing ADR when its decision changes. Record implementation
fixes and verification in the owning guide, code, tests, and Git. Keep unique
constraints and rationale when combining records.

| ADR | Summary |
|---|---|
| [0001](decisions/0001-space-model.md) | Space as product-level isolation boundary |
| [0002](decisions/0002-agent-model.md) | Agent is a separate model from User |
| [0003](decisions/0003-memory-proposal-flow.md) | Agent memory writes use the canonical applier, provenance/versioning, and ADR 0003 approval conditions, including Agent-specific proposal-only policy; the `agent` Memory scope (Agent-owned notes carrying an origin Room, and one persona per Agent gated by Run trigger origin), and the rule that a vendor CLI's own auto-memory is outside Memory and never imported |
| [0004](decisions/0004-context-wrapper.md) | Vendor context files and vendor runtime sessions are never source of truth; repository guides are development-time material only |
| [0005](decisions/0005-desktop-runtime.md) | The desktop is a browser client or an ADR 0016 execution host, never the control plane; Tauri scaffold kept but unbuilt |
| [0006](decisions/0006-plugin-module-architecture.md) | Module architecture (ServerModule registry, MODULE_REGISTRY) and official optional module control plane (PluginHost, diary) |
| [0007](decisions/0007-multi-cli-mvp.md) | Managed multi-CLI runtime usage: one ACP controller for every local CLI, three-layer Agent/Adapter/Provider separation, explicit model selection modes, exact-where-possible usage accounting, three surfaces (task, conversation, Room), sandbox ladder enforced below the vendor |
| [0008](decisions/0008-credential-channel-isolation.md) | Credential channel isolation |
| [0009](decisions/0009-capability-workflow-open-skill-system.md) | Capability, Workflow, and Open Skill framework |
| [0010](decisions/0010-agent-workbench-product-direction.md) | Personal + small-team Agent Workbench direction, dual funding paths, ACP-peer CLI runtime stance |
| [0011](decisions/0011-inquiry-domain-model.md) | Project domain aggregate roots (Inquiry Thread, Experiment, Decision Case) are `space_objects` rows; their internal tables stay domain-private; cross-aggregate edges use `object_relations`; `WorkflowExecution` node_kind extended for Action/Model/Checkpoint. Domain ownership follows ADR 0012; Project type and pacing follow ADR 0019 |
| [0012](decisions/0012-ontology-ownership-and-language-alignment.md) | `ontology` module owns `space_objects`/`object_relations`/object profiles; root contract drops `status`; aggregate-root membership rule; definition authority is code in registerable registries; Interface as an explicit primitive; Link Type / Object Profile naming; Action `applies_to` |
| [0013](decisions/0013-personal-team-content-boundary.md) | Personal vs team content boundary: creation context decides Space/scope/visibility, capture lands in the personal Space, filing is a transformation, Run-level context taint narrows derived output, cross-person read auditing; amends ADR 0001 for per-user aggregated cross-Space reads |
| [0014](decisions/0014-unified-runtime-context-engine.md) | One server-host Runtime Context Gateway for Agent task context; remote trusted-host delivery follows ADR 0016, with separate Retrieval/Policy/Usage authorities, typed deliveries, event/checkpoint continuity, product-owned Project context, and per-work-scope CLI isolation |
| [0015](decisions/0015-focus-area-classification.md) | Focus area is a user-created classification, not a second access scope: it aggregates Projects/Notes/Knowledge, participates in no access decision, and is told apart from a module by whether the thing needs code. Internal identifier `focus_area`; `domain` is reserved for this codebase's DDD vocabulary |
| [0016](decisions/0016-control-plane-execution-hosts.md) | An instance is one control plane plus N execution hosts (Machine → ExecutionHost → WorkspaceLocation → logical ProjectFolder; one Folder may have Locations on several hosts); two-tier trust — server host keeps strict sandbox isolation unchanged, a paired personal host runs a thin daemon in trusted-host mode (native execution, no sandbox, own login state); paths are host-owned, never control-plane authority; an execution host's Agent lands changes without per-change review — in place for a turn, on Task completion for a Task Run, gated by the Task's verification (§11) |
| [0017](decisions/0017-authorization-by-cost-not-authorship.md) | Authorization follows cost, reversibility, exposure and trigger origin — not authorship: an exhaustive hard-gate list (self-modification, reach-widening memory, real checkout, exposure, money above bounded defaults, credentials/deployment, Project direction) is pre-approved per instance; every other Project-internal write executes from a `manual` origin under bounds — the single exception being an Agent writing its own persona on an `agent`-scope entry, a first one as much as a revision, governed by ADR 0003 §5 — (fan-out safety ceiling ≤ 5/turn, narrower conversation pacing under ADR 0019, spend at the pipeline default with the remainder offered once) and is reviewed after via Updates with undo; a default flips from proposal to direct only once that review exists |
| [0018](decisions/0018-room-as-visibility-boundary.md) | Room visibility, limited Room membership, mainline creation, conversation setup, and frozen conversation audiences when an invitation excludes history |
| [0019](decisions/0019-project-has-no-type-field.md) | A Project has no type field; its kind is derived from the goal and what it holds, and the conversation advances one step at a time |
| [0020](decisions/0020-instance-update-through-deployer-pull.md) | Instance update runs through a deployer pull loop: the server keeps a job table and never gains Docker authority; the instance administrator's request is the ADR 0017 approval (no Proposal, no second confirmation); update = latest on the configured channel; soft drain of automation Runs; a failed stage stops the job with no automatic rollback; the deployer never recreates itself |
| [0021](decisions/0021-files-code-codemirror-drafts-and-input-resources.md) | Files & Code uses CodeMirror for complete text files; PostgreSQL recovery drafts remain private pending state while the Project Folder stays canonical; sent file state freezes as an immutable message resource read lazily through Run-scoped governed tools |
| [0022](decisions/0022-acp-runtime-authority-and-schema-epoch.md) | AgentRuntimeProfile is the mutable Agent deployment/backend authority; Agent loops use the single ACP adapter, bounded provider work has explicit execution shape, and the pre-release schema epoch is reset once after cutover |
| [0025](decisions/0025-unpublished-migration-squash.md) | Unpublished plan migration squashes preserve data through explicit history conversion. Also records the completed schema epochs and their recreation boundary |
| [0026](decisions/0026-sources-isolated-request-execution.md) | Sources-only Host execution, OS network/resource containment and shared per-request account/endpoint admission; generated-code product integration remains gated |
| [0027](decisions/0027-problem-engine-research-separation.md) | Inquiry owns the generic problem method and round close-out; Task Board status is the only Task progress; Research is a bound capability; no runtime compatibility; one-time cutover and retirement of old-model archives |
| [0029](decisions/0029-isolated-execution-workspaces.md) | Isolated conversation/delegation workspaces, frozen change sets, verified integration and durable cleanup; staged implementation |
| [0028](decisions/0028-operation-execution-core.md) | Proposed operation executor decision and frozen Plan 1 contracts; runtime not enabled |
| [0030](decisions/0030-plugin-agent-data-access.md) | Plugin data classes, owner consent, audience and release gates, attribution, taint, and vendor session isolation and reset fencing |
| [0031](decisions/0031-runtime-database-roles.md) | Least-privilege runtime and read-only backup database roles beside the offline owner channel; explicit activation/rollback, restore re-grant |
| [0033](decisions/0033-gmail-project-consent-and-private-delivery.md) | Gmail: the owner's own reading comes with the connection, one authorization per mailbox and Project for organised results, members' mail reading apart; bounded reads, private diagnostics, summaries, combined setup cards |
| [0034](decisions/0034-gmail-application-updates.md) | Gmail application updates, including authorization and recovery, private execution with shared structured results, model choice and fallback, and review and settlement |
| [0039](decisions/0039-project-collaboration-scheduled-work.md) | Project collaboration on scheduled work: one live authority rule for a Project's shared tasks (writers manage, creator is provenance, responsible-person handover), resource scopes independent of membership, independent tasks, and the one-time retirement of pre-upgrade task configuration |
| [0040](decisions/0040-project-work-authority.md) | One work authority (view/manage/execute/write/notify with reasons and next steps, person ∩ Agent, explicit ownership) and Project-owned Gmail rules: reader offers, many-to-many mailboxes, waiting on lost dependencies, same-account resume, stop and manual check |
| [0041](decisions/0041-shared-file-authority.md) | Accepted, storage core and existing originals implemented: one `files` module owns file identity, versions, content, locations and uses; the use-site alone decides who reads; Space-scoped deduplication without an existence signal; existing originals registered in place; recycle bin, purge and per-person quota |
| [0042](decisions/0042-incremental-file-backup.md) | Accepted and implemented: files under `storage/` are backed up once as hash-named objects shared by archives; restore proves every object first; a self-contained archive remains for moving off the machine |
| [0043](decisions/0043-file-version-annotations.md) | Accepted, server part implemented: PDF annotations live in the existing Reader annotation table and target one file version; page rectangles plus text evidence; the file's use decides access; two sharing states; one document note across versions; native selection first |

### Consolidated records

Use these destinations for earlier ADR numbers in Git history and test names.

| Earlier ADR | Current decision |
|---|---|
| 0023, 0024 | [0025 historical schema epochs](decisions/0025-unpublished-migration-squash.md#historical-schema-epochs) |
| 0032 | [0033 Gmail reads](decisions/0033-gmail-project-consent-and-private-delivery.md#6-in-place-reads-and-inherited-scope) and [0030 vendor session isolation](decisions/0030-plugin-agent-data-access.md#vendor-session-isolation-and-reset-fencing) |
| 0035 | [0033 combined cards and delegation](decisions/0033-gmail-project-consent-and-private-delivery.md#8-summaries-and-combined-cards) and [0034 shared application results](decisions/0034-gmail-application-updates.md#2-private-execution-and-shared-results) |
| 0036 | [0034 execution choice](decisions/0034-gmail-application-updates.md#3-owner-chosen-execution) and [0030 vendor session isolation](decisions/0030-plugin-agent-data-access.md#vendor-session-isolation-and-reset-fencing) |
| 0037 | [0034 model refusal and fallback](decisions/0034-gmail-application-updates.md#4-model-refusal-and-fallback) |
| 0038 | [0018 conversation history on Room join](decisions/0018-room-as-visibility-boundary.md#6-conversation-history-on-room-join) |

---

Historical P1 design archive: [PROBLEM_ENGINE_CONTRACT](architecture/PROBLEM_ENGINE_CONTRACT.md). Current runtime/API owners and cross-domain evidence are routed through [PROBLEM_ENGINE_ACCEPTANCE](architecture/PROBLEM_ENGINE_ACCEPTANCE.md), Inquiry, Research and Project Work; the archive is not a second current specification.

## 6. Current Work

Planned work has one durable routing entry per purpose:

| Document | Holds |
|---|---|
| [plans/backlog.md](plans/backlog.md) | Work pulled on demand |
| [tasks/deferred-register.md](tasks/deferred-register.md) | Deferred work, triggers, and outstanding acceptance gates |
| [plans/unattended-execution-hardening-plan.md](plans/unattended-execution-hardening-plan.md) | Deferred unattended execution specification |
| [Applications Plugin Plan](plans/applications-plugin-plan.md) | Applications product follow-ups |
| [Plugin Platform Extensions Plan](plans/plugin-platform-extensions-plan.md) | Conditional plugin platform extensions and their triggers |
| [Reading, File Storage And PDF Annotation Plan](plans/reading-files-annotation-plan.md) | Confirmed decisions and work packages for the reading centre, general file storage, PDF annotation, reading notes and reader Agent work |
| [File Storage Design](plans/file-storage-design.md) | Unbuilt technical design for step 1 of that plan: tables, byte authorization, joining existing originals, upload, reads, quota, backup, interfaces and packages |
| [PDF Annotation Design](plans/pdf-annotation-design.md) | Unbuilt technical design for step 2 of that plan: anchor format, tables, access, API, viewer engine, measured selection checks, region image, tests and packages |
| [plans/unimplemented-from-guides.md](plans/unimplemented-from-guides.md) | Designs removed from current-state guides; inventory only, not a pull queue |

Do not create competing task lists or a separate "current focus" document.
An approved phased implementation may use a temporary execution ledger; retire
it into the relevant current-state guides when complete. Query live instance
state when needed rather than treating a recorded snapshot as current fact.

---

## 7. Reports Policy

`.agent/reports/` is for temporary audits and one-off investigations only.

Rules:
- Reports are not source of truth for architecture, policy, or design.
- Once the durable content of a report is consolidated into `.agent/architecture/` or a
  decision record, the report should be deleted.
- AI agents must not load reports as authoritative context.
- Do not reference temporary reports from architecture docs or `context-bundles.yaml`.

Long-term architecture information must live in `.agent/architecture/` or `.agent/decisions/`.

---

## 8. Context Loading Guidance for Agents

Select the smallest relevant bundle from [context-bundles.yaml](context-bundles.yaml)
and read its relevant documents before editing. Prefer a detailed domain bundle
over a broad primary bundle; `default` is a fallback. The YAML owns bundle
membership; this table is a task-routing summary, not a second exhaustive list.
Read cross-cutting policies when triggered even if the selected bundle omits them.

| Task type | Load |
|---|---|
| Security / access change | `security-access` bundle: `SECURITY_AND_ACCESS_BOUNDARIES.md`, `POLICY_ENFORCEMENT_INVENTORY.md`, `TESTING_STRATEGY.md`, `BOUNDARIES.md` |
| Backend domain change | `backend-domain` bundle: relevant domain doc + `DATABASE_AND_TRANSACTIONS.md` + `BOUNDARIES.md` |
| Frontend / home / UI change | `frontend-product` bundle: `UI_STYLE_GUIDE.md`, `product-shell.md`, `frontend-layout.md`, `client-server-protocol.md`, module doc |
| Any new subsystem, shared mechanism, or new dependency | `REUSE_AND_DEPENDENCY_POLICY.md` + the owning module doc |
| Testing change | `TESTING_STRATEGY.md` + the specific test file's domain doc |
| Host daemon / pairing / host transport | `host-daemon`; add `imported-cli-history` for imports or `project-folder-artifact` for folder access |
| Runtime / agent / run change | `runtime-agent` bundle: `EXECUTION_MODEL.md`, `RUNS_AND_OUTPUTS.md`, `agents.md`, `BOUNDARIES.md` |
| Memory / activity / proposal change | `memory-activity-proposal` bundle: `MEMORY_ACTIVITY_PROVENANCE.md`, `MEMORY_MODEL.md`, `PROPOSALS.md` |
| Project Folder / artifact / path change | `project-folder-artifact` bundle: `ARTIFACTS.md`, `EXECUTION_MODEL.md`, `hosts.md`, `project-files.md` |
| Dogfooding / product slice | `tasks/deferred-register.md` + `PRODUCT_AND_BOUNDARIES.md` + `NON_GOALS_AND_DISABLED_SURFACES.md` |
| Picking up planned work | `plans/backlog.md` + `tasks/deferred-register.md` + `plans/unimplemented-from-guides.md` |
| Sync / offline / local-first compatibility | `local-first-compatibility` bundle: `LOCAL_FIRST_COMPATIBILITY.md`, `sync-and-conflicts.md`, `mobile-client.md` |

Development workflow and authorization rules live in the synchronized
[AGENTS.md](../AGENTS.md) / [CLAUDE.md](../CLAUDE.md) bodies. Product invariants
live in [BOUNDARIES.md](BOUNDARIES.md) and the owning guides; new module/route
work follows [MODULE_DEVELOPMENT_GUIDE.md](architecture/MODULE_DEVELOPMENT_GUIDE.md),
including its official-plugin exceptions. Do not duplicate those rules here.

`server/test/agentGuides.test.ts` checks bundle targets, relative links, INDEX
coverage, and equality of the complete AGENTS/CLAUDE bodies (excluding titles).
Update that invariant when intentionally changing the guide structure.

---

## 9. Development Guides Versus Product Runtime

`CLAUDE.md` and `AGENTS.md` are hand-maintained repository development entry
points. `.agent/` holds development policies, architecture references, and task
routes; `docs/` and package READMEs also provide human-facing operations guidance.

These are development-time instructions, not generated runtime artifacts. Their
routing and task-scoping instructions apply to repository work; canonical
architecture and accepted decisions define the product boundaries. If code and
those boundaries disagree, report the discrepancy rather than interpreting
implementation truth as permission to bypass a boundary.

Server-host runtime context uses the Runtime Context Gateway; remote trusted
hosts use ADR 0016's prompt/tool delivery. Neither path discovers repository
vendor files as implicit runtime authority. See
[ADR 0004](decisions/0004-context-wrapper.md). Runtime-only vendor control files
or Skill artifacts are owned by their product subsystems, not by this
development index. Repository guides are maintained independently of runtime delivery artifacts.
