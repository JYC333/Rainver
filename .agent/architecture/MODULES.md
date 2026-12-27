# Modules

> Current module map and ownership facts. Source of truth is the code:
> `server/src/gateway/routeRegistry.ts`,
> package facades, and boundary tests.

## Repository Roles

| Path | Role |
|---|---|
| `server/` | TypeScript API backend. The gateway module is permanent; unknown API paths return the local 404 catch-all. |
| `server/src/db/schema/` | Drizzle schema authoring source for database table/constraint/index shape. |
| `server/migrations/` | The append-only migration chain applied by the server migration runner — the frozen `0000_baseline.sql` plus one numbered file per schema change, generated from `src/db/schema/`. See `server/migrations/README.md`. |
| `apps/web/` | Web client. It consumes APIs and shared protocol types; it is not a business-rule authority. |
| `catalog/` | Built-in definitions, including agent roles and capabilities. |
| `packages/protocol/` | Shared TypeScript protocol package only. No handlers, persistence, routing, or authority. |
| `packages/reader-document/` | The Reader document tree shared by the server's canonical reading writer and the web Reader: the node/mark whitelist, `normalizeReaderDocument` (an unsupported or misplaced node, or nesting deeper than `READER_MAX_NESTING_DEPTH`, degrades to its text instead of hiding the document or exhausting the stack; one normalization, including malformed inline entries and degraded text, visits at most `READER_MAX_NODES` input nodes and `normalizeReaderDocumentBounded` reports `truncated` past it) and the one markdown-it Markdown converter. Browser-safe; no product logic, no I/O. |
| `packages/outbound-guard/` | The one outbound HTTP boundary. The control plane's Source fetches use all of it through `server/src/modules/sources/outboundUrlSafety.ts`: the private-address block list, the address a connection is pinned to, the redirect and credential rules, and the body ceiling. The host daemon's egress proxy uses the block list alone — it resolves and dials the address itself, so it has no pinning race to close. No product logic. |
| `ops/` | Compose files, env templates, and scripts. |
| `deployer/` | Host deployment subsystem behind the deployer boundary. |
| `sandbox/` | The image for `sandbox-runner`, which is the instance's built-in execution host: the `rainver-host` daemon in strict mode. CLI execution is the host daemon protocol, on every host. |

Current server ownership is summarized in
[`SERVER_OWNERSHIP.md`](SERVER_OWNERSHIP.md).

## Module Kinds

| Kind | Meaning |
|---|---|
| `kernel` | Identity, isolation, governance, execution spine. |
| `infra` | Cross-cutting infrastructure and runtime/host integration. |
| `capability` | Skill library, diagnostic manifests and reviewable evolution surfaces. |
| `product` | User-facing domain feature surface. |
| `frontend-support` | Backend read models and aggregation endpoints for UI views. |
| `support-package` | Import-only package with no HTTP module registration. |

## Module Kinds vs. Official Optional Modules

**ServerModule** (in `gateway/routeRegistry.ts`) is the internal backend code registration unit. All `ServerModule` entries are unconditionally mounted at startup — they are not toggled at the code level.

**PluginHost** activates official plugin package artifacts from `server/dist/official-plugins/<plugin_id>/` after core server modules and before the API catch-all. Source for bundled official plugins lives under `plugins/official/<plugin_id>/`. PluginHost is the startup activation point for official plugin routes, jobs, scheduled tasks, and proposal appliers. Activation is synchronous by contract.

**Official Optional Modules** are a product control-plane layer above `ServerModule` and `PluginHost`. They gate runtime behavior (route responses, job handlers, scheduled tasks, proposal appliers, context contribution) via DB-backed plugin enablement, without per-scope route mounting. See [`OFFICIAL_OPTIONAL_MODULES.md`](OFFICIAL_OPTIONAL_MODULES.md) and ADR 0006.

The `plugins` module (Kind: `kernel`) is the control plane for official optional modules. Built-in official plugin code is activated through `PluginHost` and gated by the plugin guard in route handlers or host-wrapped contribution points.

Server-owned contribution registries are static boot composition, not dynamic
plugin lifecycles. Action-node, Automation-target, Workflow-outcome, autonomy,
Project overview, and Run-finalization registrations carry a stable owning
module id. Re-registering the same key from the same owner is allowed because a
test process may build multiple Fastify apps; a different owner claiming an
occupied key fails immediately and names the existing owner. Project Attention
is the deliberate exception: its `replace()` API makes replacement by
`areaKind` explicit. Cross-module contributions are registered from the owning
module's `registerRoutes` path, not as import side effects.

## Registered HTTP Modules

Core modules are `always_on=True`. Optional product routes are still mounted by PluginHost, but respond with `plugin_disabled` when the plugin is disabled for the space/user.

The Module column is each entry's `ServerModule.name`; where it differs from the directory (`knowledge_promotion`, `project_review`, `project_research`, `runtime_context`, `project_folder_execution_configs`, `frontend_support`), the code lives under the camelCase directory (`knowledgePromotion/`, `runtimeContext/`, `frontendSupport/`, …).

| Module | Kind | Routes | Public facade | Main ownership / notes |
|---|---|---|---|---|
| `system` | infra | `/health`, `/server/health`, `/status`, `/server/features`, `/features`, `/system/instance-settings` | empty | Server health, component-level runtime status, feature descriptors, and instance-admin operational policy routes. `/health` is a container probe; `/status` reports database, per-scheduled-task liveness, jobs-worker presence, and queue depth, and requires a space owner/admin. |
| `auth` | kernel | `/auth/*`, `/me`, `/me/spaces` | yes | Users, auth accounts, sessions, feature-gated API keys, Google auth. |
| `spaces` | kernel | `/spaces`, `/invitations` | empty | Spaces, memberships, invitations, and the default seeds (`seedSpaceDefaults`) applied inside the Space-creation transaction. |
| `calendar` | product | `/calendar/events*` | empty | Personal and Household calendar events, live Space membership authorization, and date-range overlap queries. See [modules/calendar.md](../modules/calendar.md). |
| `catalog` | capability | `/server/catalog*` | yes | Read-only on-disk catalog of capability and template manifests: only regular (non-symlinked) manifests up to 256 KiB are parsed, each from one no-follow handle (`openFileBeneathRoot`) with a bounded read (`readHandleBounded`, shared from `@rainver/folder-read`), an oversized one lists as `parse_error`, a missing catalog is `catalog_available: false` while an unreadable one is an error, and the summary counts entries without parsing them. |
| `skills` | capability | `/skill-sources*`, `/skill-packages*`, `/skills*` | yes | Skill library: original imported packages, review, scoped bindings, selection and overlays. No callable authority or capability registry. |
| `streaming` | infra | `/runs/{runId}/turn/stream`, `/me/agent-attention/stream` | empty | Agent turn SSE stream, as ordered parts, and the authorized Agent Attention aggregate stream. |
| `notifications` | infra | `/server/notifications/webhooks/*`, `/me/connectors/wechat/*`, `/projects/{projectId}/notification-preferences` | empty | [Personal channels and Project preferences](../modules/notifications.md), durable Activity Inbox pointers, queued iLink delivery, and webhook egress policy. |
| `networkProfiles` | infra | `/network-profiles*` | empty | Direct and proxy routing profiles for providers and CLI runtimes. |
| `providers` | infra | `/providers*` | yes | Model providers, credential pools, provider invocation, and managed-subscription OAuth. There is no separate credentials route module, and no CLI credential is brokered: a CLI's login lives with its copy on an execution host (ADR 0016). |
| `importedSessions` | product | `/workspace-locations/{id}/ambient-sessions*`, `/projects/{id}/imported-sessions*`, `/imported-sessions/*` | empty | Ambient CLI history from a paired execution host: enumeration and replay over ACP `session/list`/`session/load` (never a vendor session file), record-level reconciliation, per-Location consent, and extraction into a Project Brief draft plus a project-memory packet. Importing and deleting require the host's registered owner (ADR 0016); reading goes through the canonical content predicate, and a transcript requires `full` access. Writes nothing itself — extraction produces proposals only (ADR 0003). See [modules/imported-sessions.md](../modules/imported-sessions.md). |
| `usage` | frontend-support | `/usage*` | yes | Token usage ledger and permission-filtered read models for managed API calls, provider-proxy calls, exact Run-attributed subscription CLI usage, and managed-profile CLI transcript recovery imports. Usage events are registered content resources with owner, visibility, disclosure level, source snapshot, and copied `selected_users` or `space_shared` disclosure grants. User aggregation filters events through the canonical content predicate before grouping; instance operations receive only de-identified totals. Protocol/schema values reserve future manual and cross-instance imports, but no product ingestion endpoint exposes them. Raw prompts, messages, request/response bodies, transcripts, and provider secrets are excluded. |
| `runs` | kernel | `/runs*` (including the Run tool surface `/runs/:runId/tools…`, gated by the Run's own bearer token), `/internal/runs/execute` | yes | Run lifecycle, execution, events, pre-cleanup deterministic Verification Engine, run-scoped verification results, finalization, runtime bridge, outputs/artifacts. |
| `artifacts` | product | `/artifacts*` | empty | Client-facing artifact list/get/export and run materialization artifacts. |
| `files` | kernel | `/files/uploads/{uploadId}` (tus `HEAD`/`PATCH`, state `GET`), `/files/uploads/{uploadId}/content`, `POST /me/files/{fileId}/copies` | yes | Shared original files (ADR 0041): identity, versions, content, locations, uses, uploads, copies, recycle bin and purge, sweeps and integrity check, quotas and `serveFile`. Single writer of its tables. Modules that show files register a `FileUseSite` (`sources`, `artifacts`). Commands: `file.upload.begin`, `.commit`, `.cancel`, `file.import`, `file.add`, `file.copy_to_space`, `file.use.remove`, `file.restore`, `file.purge`, `file.storage.quota.set` (instance admin); queries: `file.upload.matches`, `file.list`, `file.get`, `file.storage.usage`, `file.storage.accounts` (instance admin). Agents: list, get, import, add and `file.share.propose`. See [modules/files.md](../modules/files.md). |
| `projects` | product | `/projects*`, `/me/project-updates/stream` | yes | Projects; their Project Folders are served by the `projectFolders` module (including `GET/POST /projects/{projectId}/folders` list/create). `ProjectSourceBindingService` is the application boundary for project source-consumption configuration; its HTTP/schema ownership move is tracked separately. Also owns the Project Kernel (ADR 0011): Brief Versions (no Project type field — ADR 0019) and the registered-adapter Attention aggregation (`attentionRegistry.ts`) that other Mode-owning modules (e.g. `inquiry`) plug into — `projects` never queries another domain's tables directly. |
| `inquiry` | product | `/projects/{projectId}/inquiry*`, `/projects/{projectId}/graph/combined` | yes | Inquiry Domain (ADR 0011): Question/Hypothesis Threads with typed state, working Thread relations, statement revisions, confirmed Iterations, Evidence Signals over the Project Corpus, Candidate consolidation, bounded Review Packets, and read-only Delta Briefs. Threads are `space_objects` rows and their edges are `object_relations` (ADR 0011 decisions 1 and 3); the module owns the extension table and the domain state around it. Its retrieval adapter revalidates Project membership against canonical rows; its Inquiry and Combined Project graph producers are bounded read models. Registers Overview and Attention adapters into `projects`' registries. |
| `experiments` | product | `/projects/{projectId}/experiments*` | yes | Experiment Domain (ADR 0011): stable Definitions, immutable executor-config Versions, Runs with frozen config snapshots, Observations, and reviewed Interpretations that convert to Inquiry Evidence Signals. Definitions are `space_objects` rows (ADR 0012); the root carries identity, ownership, visibility and the display label. Do not also store the name on `experiment_definitions`. The internal tables (versions, runs, observations, interpretations) stay domain-private under B12C. `manual` and `managed_code_comparison` are executor types under one authority. Managed comparison launch maps an approved Version to a governed Run, preserves Project Folder/sandbox/credential policy, captures parsed metrics as Observations, and reconciles terminal Run state idempotently. |
| `knowledge_promotion` | product | `/projects/{projectId}/knowledge-candidates*`, `/projects/{projectId}/knowledge-candidate-review-packets*`, `/projects/{projectId}/knowledge-candidate-extractions*` | empty | Note/Inquiry/Experiment-to-Knowledge promotion, AI-assisted Candidate extraction, and source-change revalidation. Candidates pin immutable source revisions, inherit source visibility, enter bounded review packets, and create proposal-gated Knowledge writes. Extraction uses governed Runs and cannot write canonical Knowledge. The leased outbox sweep records retry diagnostics and idempotent no-impact/candidate outcomes. |
| `project_review` | frontend-support | `/projects/{projectId}/review-sessions` | empty | Ephemeral cross-domain Project Review composition over bounded Inquiry and Knowledge Promotion packets. It stores no Candidate or decision state and links actions back to the owning domains. |
| `decisions` | product | `/projects/{projectId}/decision-cases*` | empty | Decision Cases, Options, Criteria, scored trade-offs, Commitments, and an atomic explicit Commitment-to-Delivery-Task action. Cases are `space_objects` rows (ADR 0012) whose title is the root's; Options/Criteria/scores/Commitments stay domain-private under B12C. Decision-to-Thread is a `derived_from` edge in `object_relations`. Both endpoints are ontology objects, which is the shape B12A's join-table exception excludes. Its Case list and detail reads are shared with the personal Assistant (`decisions/personReads.ts`, see `modules/agents.md`). Registers a Decision attention adapter. |
| `learning` | product | `/learning*`, `/projects/{projectId}/learning-*` | empty | Space-global and Project-contextual Learning Objectives/Items anchored to shared versioned Knowledge, with per-user concurrency-safe mastery state and fixed-interval review foundations. Registers no Project-shell adapters. Learning is a Space-level concern. |
| `project_research` | product | `/projects/{projectId}/research*` | yes | Generic Project Research implementation: Project-level standing comparison plus Thread-scoped focus workflows, stage/checkpoint projection, artifact links, profile-aware screening criteria, and evidence-matrix/synthesis/integrity reads. A focus Research Workflow is a Project-scoped `space_objects` aggregate: the root owns identity, visibility, provenance, title, and timestamps; `project_research_workflows` is its status/state extension. Its pinned Inquiry Thread is the active structural `about` edge in `object_relations`, filtered by both visible endpoints; the API's `primary_thread_id` is derived only. Every run kind uses immutable execution-per-pass `WorkflowExecution` authority. `project_operations` is the long-lived domain projection linked to the current pass; it is not a second workflow engine. |
| `research` | product | `/projects/{projectId}/research/query-strategies`, `/research/query-strategies*` | empty | Research query-strategy evaluate / retry / materialize / activate. Distinct from `project_research` standing/focus workflows. |
| `policy` | kernel | `/internal/policy/*`, `/runtime-context/policies*`, `/authorization-requests/{requestId}/{approve,reject}`, `/runs/{runId}/authorization-requests`, `/policy/action-grants*` | yes | Service-authenticated policy enforcement and proposal-apply gate; authorization-request approval and action grants; immutable Runtime Context Policy versions/bindings, deterministic hard-constraint intersection, scoped ACLs, typed mutation audits, and execution-control preflight snapshots. |
| `runtime_context` | kernel | `/runtime-context/*` | yes | Work Context read/create, preview, and checkpoint corrections. The public facade is also the support-package gateway listed below. |
| `contentAccess` | kernel | `/content-access/*` | empty | Resource visibility, access logs, demotion disclosures, and publication-proposal writes. |
| `proposals` | kernel | `/proposals*` | yes | Proposal approval/apply orchestration and applier registry; unsupported proposal types fail closed. |
| `sessions` | product | `/sessions*` (including `/sessions/{sessionId}/execution-context*`), `/conversation-inputs/media*`, `/conversation-inputs/voice` | empty | Conversation identity, canonical messages, destination-scoped drafts at the web edge, execution-context preflight/initialization and attachment mutations, user × session backend bindings, idempotent manual retry linkage, and serialized turn claims. The execution-context row is the sole Host/Primary/attachment admission authority; the vendor session a Conversation × Agent continues lives on its Host thread (`hosts`), and canonical messages remain the record. |
| `agentRoles` | product | `/agent-roles*` | empty | Catalog-backed role list/read/create-agent surfaces. |
| `agents` | product | `/agents*` | empty | Agent profiles, versions, assistant chat/settings, direct conversation Host admission and retry routes, template services, agent-scoped run/proposal reads. |
| `agentGroups` | product | `/agent-groups*` | empty | One-task collaboration records opened by Room messages: timeline, trace, pause/resume/cancel. Not a second conversation UI. |
| `rooms` | product | `/rooms*`, `/projects/{projectId}/mainline-room`, `/projects/{projectId}/conversations` | empty | Project-bound Rooms, rosters, conversations, Room retry and recipient capability admission. See [modules/rooms.md](../modules/rooms.md). |
| `prompts` | capability | `/prompts/assets*` | empty | Prompt asset facade over evolvable assets, built-in manifest sync, immutable prompt versions, rendering/preview, evaluation evidence, labeled deployment refs, production promotion proposals, rollback, and runtime resolution. Writes and the Reading Method commands are keyed core commands; render preview and resolution are read-only core queries. |
| `personalMemoryGrants` | kernel | `/personal-memory-grants*` | empty | Personal memory grant preview/create/list/revoke/audit. |
| `memory` | kernel | `/memory*` | yes | Memory entries, read logging, search, and memory proposal creation. |
| `contextOps` | frontend-support | `/context-ops*` | empty | Retrieval health, diagnostics, review-cycle run, and observation scans. |
| `askSpace` | product | `/ask-space/think` | empty | Cited, gap-aware same-Space answer. |
| `crossSpaceRetrieval` | product | `/me/retrieval*`, `/spaces/{spaceId}/egress-notifications`, `/me/notifications` | empty | Sole content-bearing personal cross-Space exception: independently gated retrieval, pointer persistence/re-resolution, source-private summaries, disclosed explicit fused storage, and pointer-only egress notifications. |
| `activity` | product | `/activity*` | yes | Activity records, upload, review/archive, consolidation, and summary runs. |
| `capture` | product | `/captures`, `/captures/{activityId}/relocation` | empty | The single capture entry behind one floating affordance. Four destinations (object marginalia, Project marginalia, Project raw material, personal inbox); every one writes an `activity_record` first (B9/B12), and the two marginalia destinations project the text into the caller's own private note in the same transaction. Ownership and pipeline are separate axes here: Project-owned material can still be raw, and Project-scoped marginalia is still private (ADR 0013 decision 4). Relocation moves or copies a capture to another destination by block id, and is also the promotion path from private marginalia to team material; move needs authority over the content, and taking another member's content out of a Space needs `spaces.member_copy_out_enabled` (ADR 0013 decision 9). |
| `captureFiling` | product | `/me/filings` | empty | Filing a personal capture into a Project (ADR 0013 decision 8): a transformation, not a copy — a new object in the target Space, the capture left in the personal Space as provenance. |
| `focusAreas` | product | `/focus-areas*`, `/space-objects/{objectId}/focus-area`, `/projects/{projectId}/focus-area` | empty | User-created durable focus areas and the classification of content into them. Classifies only — it participates in no access decision ([ADR 0015](../decisions/0015-focus-area-classification.md)). Owns the two classification writes because one concept applies to several object kinds. Owned content is classified by its owner; ownerless content by anyone who can read it, which `ck_space_objects_private_owner` makes safe by forcing ownerless to imply `space_shared`. Oversight is excluded from that check — it is a read-only capability and must not authorize a write. Archiving or deleting an area never removes what points at it: the FKs are `no action`. `GET /focus-areas/{id}/contents` keyset-pages Projects (name, id) and readable objects (`updated_at` desc, id) inside the unchanged `contentReadSql` gate: `limit` (default 100, max 200) applies to each list, and the opaque `projects_next_cursor` / `objects_next_cursor` are passed back as `projects_cursor` / `objects_cursor`; each list continues from its own cursor and an omitted cursor reads that list's first page. A cursor from another area or list is a 422. The Domain page continues both lists and pages its classification pickers through the existing offset `/projects`, `/knowledge/notes` and `/knowledge/items` pages, hiding entries whose own `focus_area_id` is already this area. |
| `publications` | product | `/publications*` | empty | Targeted immutable snapshots, target-Space discovery/import, and revocation. After revoke, target members see metadata (and an empty snapshot payload) rather than the published body; the imported copy remains. |
| `sources` | product | `/sources*` | empty | Source connections, source items, extraction evidence, trust helpers, summary runs. Recipe planning/create/dry-run/activation and version reads use the unified `SourceRecipeService`. |
| `reader` | product | `/reader*` | empty | Shared document resolution and Reader workspace. See [READER.md](READER.md). |
| `sourceAnnotation` | support-package / product | — (its retry/episode routes are served by `informationDigest`) | empty | The objective annotation pass over incoming source material, and the domain skeleton it classifies against. Owns `source_item_annotations`, the coarse code-owned domain registry (the reference frame serendipity gaps are computed against), depth/genre vocabulary, and annotation-v2 normalized stance target/polarity. System-level and enabled for every subscribed source, decoupled from user-configured `source_post_processing_rules`, because an item no rule covers is otherwise silently uninterpretable downstream. Records what an item *is* and what conclusion it reaches, never whether it is interesting: annotations are shared space-wide. Scan paths enqueue best-effort; a scheduler sweep recovers lost enqueues and spaces blocked on setup. |
| `interestProfile` | support-package / product | — (surfaced by `informationDigest`) | empty | Per-reader, owner-private interest profile: directly editable named topics on a controlled-growth axis, deterministic recurring-phrase candidates, configurable thresholds/quotas, and recency-weighted coverage derived from annotations joined to the reader's own read state. The fact layer runs automatically before personal digest selection. Only explicit owner acceptance/direct creation activates a topic. Maturity (`cold`/`warming`/`warm`) is explicit. Must never consume serendipity feedback (B54). |
| `informationDigest` | product | `/spaces/{spaceId}/information-digests*`, `/spaces/{spaceId}/projects/{projectId}/information-digests*`, `/spaces/{spaceId}/information-briefings*`, `/spaces/{spaceId}/projects/{projectId}/information-briefings`, `/spaces/{spaceId}/reading*`, `/spaces/{spaceId}/projects/{projectId}/reading*`, `/spaces/{spaceId}/interest-profile*`, `/spaces/{spaceId}/source-annotation/*` | empty | Owns deterministic persisted personal/Project daily snapshots, attribution, the interest-profile owner surface, optional starter packs and bounded history annotation backfill, separately budgeted serendipity standby acquisition/selection/feedback, one-way Project Corpus filing, and the hidden daily/weekly Automation target. Project snapshots expose personal reading only through B56-thresholded anonymous aggregates. See [modules/information-digest.md](../modules/information-digest.md). |
| `knowledge` | product | `/knowledge*`, `/notes/collections*` | empty | Knowledge items, notes, sources, entity links, source links, read model, and proposal appliers. Notes carry the Project notebook role registry (`noteProjectRoles.ts`), the Note → Knowledge promotion channel (a normal knowledge-item proposal plus a `provenance_links` row naming the source Note), the jot-a-note action, and the cross-type note link picker's accepted target set. Object profiles and object relations are served under these paths but stored by `ontology` (B12I). |
| `relations` | product | `/relations*` | yes | People, organizations, identities, affiliations, relation notes, and relation provenance links over shared `space_objects` / `object_relations`. |
| `academic` | product | `/academic*` | yes | Academic paper object extension, paper authorship links, and citation links for the `academic_paper_v1` extraction profile and graph lenses. |
| `graph` | frontend-support | `/graph*` | empty | Read-only `GraphProjection` routes and per-user graph view-state persistence over visible `space_objects` / `object_relations`. |
| `evolution` | capability | `/evolution*` | empty | Evolution targets/signals, strategy assets, selector decisions, experiences, review prompts, validation reads, review artifacts, evolution proposal bundles with partial approval and guarded version-set rollback, and the domain-owned `evolution_review` autonomy candidate handler. |
| `tasks` | product | `/tasks*`, `/boards*`, `/me/tasks` | empty | Boards, tasks, task-run links, task evaluation, and run-finalized hook. Registers the Delivery Overview/Attention projection over Project Tasks; there is no parallel Delivery aggregate. |
| `projectWork` | product | `/projects/{projectId}/board`, `/projects/{projectId}/board/columns`, `/projects/{projectId}/updates*`, `/tasks/{taskId}/work`, `/tasks/{taskId}/work-history` | empty | Board read model and column configuration, Updates stream + undo, Task work projection and work history. |
| `plans` | product | `/plans*` | empty | Durable plan/version execution read and command surface: approval-gated materialization, structured list/detail views, execution, reconciliation, and revision. |
| `project_folder_execution_configs` | product | `/projects/{projectId}/folders/{folderId}/execution-config*` | empty | Project Folder execution config read/create/update. |
| `projectFolders` | product | `/projects/{projectId}/folders*` | yes | Project Folder records, PathPolicy, sandbox/worktree helpers, and Files & Code (tree/file/git status/diff, CodeMirror drafts, Save to Folder, and revision restore-as-draft) routes. Remote reads and human saves authorize through `hosts`/`connectionRegistry` and execute shared `@rainver/folder-read` on the owning daemon. There is no separate console route module. |
| `hosts` | infra | `/hosts*` | empty | Pairing, registration, workspaces, installations, provider bindings, host-side login stream. See [modules/hosts.md](../modules/hosts.md). |
| `acpAgents` | infra | `/acp-agents*` | empty | ACP agent registry overlay for host installations. |
| `systemCommands` | infra | `/system/commands/{commandId}` | empty | Durable system settings / tool configuration commands (`system_command_intents`, the `system_command` Job worker) and their issuer-only status read; each kind's effect and authority live with its owning module. See [SYSTEM_ACTIONS](SYSTEM_ACTIONS.md#system-settings-and-tool-configuration-commands). |
| `routing` | infra | `/runs/{runId}/route-decision` | empty | Read of the C2 route decision stamped on a Run. |
| `jobs` | infra | `/jobs*` | yes | Durable job queue, worker, and registry-dispatched handlers. Re-exports scheduler types. New scheduler code imports `scheduler`. Do not add scheduler callers through `jobs`. |
| `autonomy` | infra | none | empty | Owns the `autonomous_tick` native Automation target, exact-coverage domain candidate registry, durable candidate/tick audit, deterministic ranking, per-candidate bounded launch, private report provenance, successful-review cursors/signal links, and stale-review recovery. `periodic_digest` and `evolution_review` share the observe/launch queue and safety invariants. Automations never imports this module. |
| `automations` | product | `/spaces/{spaceId}/automations*` | empty | Server-owned automations, schedule/manual fire, credential preflight, scheduler state in `scheduler_tasks`, fixed WorkflowExecution DAG scheduling, bounded per-node attempts, and protocol-declared native target dispatch through an exact-coverage handler registry. Target-owning domains register their own handlers; unknown or handlerless targets fail closed. Also owns registered deterministic Workflow Action handlers and a terminal-outcome registry that lets owning domains project results without Automations writing their tables. Registers the operational-alert attention adapter over Project Automations, visible Runs, and operational alerts; there is no parallel Operations aggregate. |
| `dailyReports` | product | `/daily-capture-report*` | empty | Daily capture report user settings, manual run of one complete local day of the configured timezone (by default the last one; one report per person and day, never rewritten; a scheduled slot reports the day before it), scheduler scan, scheduler state in `scheduler_tasks`, durable job handler. |
| `backups` | infra | `/system/backups*` | empty | Server-owned full-system backup service. The deployment enables the capability and supplies storage/database access; the scheduled reconciler reads interval, retention, log inclusion, and startup behavior from instance settings. |
| `deployment` | infra | `/deployments/status`, `/deployments/jobs*`, `/internal/deployment/*` | empty | Instance update authority (ADR 0020): admin-created jobs, deployer pull channel, stage-event audit; owns `deployment_jobs`, `deployment_job_events`, `deployment_observations`. Holds no Docker authority. |
| `agentAttention` | frontend-support | `/me/agent-attention`, `/me/agent-attention/item`, `/me/agent-attention/item/results`, `/me/agent-attention/conversation`, `/me/agent-attention/conversation-status`, `/me/agent-attention/snapshot`, `/me/agent-attention/views`, `/me/agent-attention/read-state` | empty | Authorized Agent work projection and personal subject reading state. Its repository is an explicit cross-domain read boundary: it reads `task_merges` and `project_work_events` with live Task access for pending merge subjects, while hosts/projectWork retain all transition and write authority (B33); see [guide](../modules/agent-attention.md). |
| `frontend_support` | frontend-support | `/home/summary`, `/me/summary`, `/me/timeline`, `/me/pending` | empty | Backend aggregate read models for Home and personal cross-space views. There are no separate `home` or `me` modules. |
| `plugins` | kernel | `/plugins*` | yes | Official optional module control plane: descriptor registry, DB-backed enablement, plugin guard. Must be registered before PluginHost activation. |

## Plugin-Hosted HTTP Surfaces

These routes are not `ServerModule` entries. They are mounted by `PluginHost` after `SERVER_MODULES` and before the API catch-all.

| Plugin | Kind | Routes | Main ownership / notes |
|---|---|---|---|
| `diary` | product (operation package) | none (`plugin.diary.*` P1 operations) | Personal, user-level diary: entries, same-day history, reflection Job; every operation `sensitive`, save/delete person-only, Agent writes only append Proposals. Entries are editor-owned user documents, not raw ActivityRecord input. See OFFICIAL_OPTIONAL_MODULES "Diary package". |
| `finance_ledger` | product (operation package) | none (`plugin.finance_ledger.*` P1 operations) | Space-scoped double-entry finance ledger with owner-only private accounts and uploader-only import batches. Posting uses canonical Proposals. See [Finance ledger package](OFFICIAL_OPTIONAL_MODULES.md#finance-ledger-package). |

The Project-level operation package `phd_application` (PhD Application, formerly `applications`) mounts no routes: it is reached only through `/api/v1/actions` and `/api/v1/queries` and the Agent tool entry; see [OFFICIAL_OPTIONAL_MODULES](OFFICIAL_OPTIONAL_MODULES.md#phd-application-package).

## Code-Only Support Surfaces

| Package | Kind | Public facade | Main ownership / notes |
|---|---|---|---|
| `runtimeAdapters` | support-package / infra | yes | Runtime adapter specs/types only. Consumed by `agents`, `automations`, `hosts`, and `runs`; not route-registered. |
| `runtimeContext` | support-package / kernel | yes | Owns the public `RuntimeContextGatewayPort` contract, executable invocation inventory, and versioned Work Context Setup API. The invocation gateway facade now binds live planning, persisted execution controls, Delivery/Snapshot creation, acknowledgement, Usage reconciliation, and finalization; managed/Chat/provider-task production callers are still being cut over. Other modules may import only the public facade, not its internal contract or inventory files. |
| `dataPacks` | support-package / product | empty | Code-owned, read-only system Data Packs (`catalog.ts`, `packs/`): stable id, independent `content_version`, pinned `content_sha256` and a consumer-Role allowlist. Delivered only by `runtimeContext/roleSystemResources.ts` as a versioned reference item; no routes, tables or writers. See [runtime-context](../modules/runtime-context.md#role-system-skills-and-data-packs). |
| `routeUtils` | support-package / kernel | empty | Shared route helpers for DB pool access, identity resolution, pagination, parsing, route error handling, and PostgreSQL constraint-error detection. |
| `archives` | support-package / infra | empty | Shared ZIP directory inspection and streaming primitives over `fflate` for Skill archive import and the export of Project work documents. Each consumer owns its validation and limits. |
| `access` | support-package / kernel | empty | Shared resource visibility predicates, common SQL read predicates, and space role helpers. It does not replace PolicyGateway or domain-owned ACLs. |
| `settings` | support-package / infra | yes | Generic scoped settings store for low-frequency instance, space, user, and space-user settings, including instance operations policy shared by system routes, backup, and access-log retention. Product modules own validation and DTOs; new code must not add feature-specific settings tables. |
| `scheduler` | support-package / infra | yes | In-process periodic task registry, scheduler task state store, and background service startup composition. |
| `ontology` | support-package / kernel | empty | Owns the ontology's definitions and the SQL behind them (ADR 0012, B12I): the Object Type / Link Type / entity registries and their interface declarations, registry-backed validation for the closed sets the database only format-checks, polymorphic status resolution, the object-schema suggestion engine, and `PgOntologyRepository` (object profiles, relation hints, schema export/import, object relations). The public surfaces keep their `/api/v1/knowledge/` paths and `PgKnowledgeRepository` delegates. The client-visible URL stays on those paths. Proposal creation and Claim lookup are passed in as an explicit seam rather than duplicated. |
| `retrieval` | support-package / infra | yes | Shared retrieval engine: projection, search, ranking, embeddings, rerank/rewrite/synthesis provider tasks, feedback, and maintenance. Owning domains expose content through retrieval adapters; not route-registered. See [`CONTEXT_AND_RETRIEVAL_LAYER.md`](CONTEXT_AND_RETRIEVAL_LAYER.md). |
| `systemActions` | support-package / kernel | empty | System Action registry, executor registry, gateway/dispatcher, Run tool grants and scenario tool allowance. Callable Tools are registered here, not in `skills`. See [`SYSTEM_ACTIONS.md`](SYSTEM_ACTIONS.md). |
| `execution` | support-package / infra | empty | Shared deterministic graph scheduling (`ExecutionGraphScheduler`), action-node execution, node input resolution and execution-graph recovery for Plans and fixed Workflows. Domain services own persistence and node materialization. |
| `extractionProfiles` | support-package / product | empty | Extraction-profile registry composing the document and academic profiles that materialize Project source items into objects. |
| `projectFolders/sandbox`, `projectFolders/codePatch` | module-internal infra | yes via `projectFolders` | Worktree preparation and code-patch collection/apply ports for server-host Locations, behind B62's `assertServerHostLocation` guard. A CLI Run's working directory belongs to the daemon. Code-patch apply and rollback still touch disk here. Path validation (`validatePath`, forbidden paths, secret-like diff redaction) lives in `@rainver/folder-read`, shared with the host daemon. |

Batch activity consolidation is served by the `memory` module (`POST /memory/consolidation/run`) over the consolidation job and repository in `activity/`.

## Extension Registries And Hooks

| Concern | Owner | Registration model |
|---|---|---|
| HTTP routes | server `gateway/routeRegistry.ts` + `PluginHost` | `ServerModule` entries mounted under `/api/v1`, then PluginHost mounts official plugin routes, then the catch-all. |
| Periodic tasks | server `modules/scheduler/SchedulerRegistry` | Server startup registers `ScheduledTask`; owning server modules keep tick behavior. |
| Scoped settings | server `modules/settings/scopedSettings.ts` (`ScopedSettingsStore`) | Owning modules define typed descriptors and product validation; the settings module owns generic persistence for instance/space/user/space-user settings. |
| File use sites | server `modules/files/useSites.ts` (`fileUseSites`) | The module of the object that shows a file registers one site per use kind from its init path; a second owner for a kind is refused. |
| Rows kept for a file version | server `modules/files/purge.ts` (`registerVersionDependent`) | The owning module registers one `purge` from its init path; it deletes the module's own rows when a file is purged. |
| Guard of a content type | server `modules/access/contentPolicyGuards.ts` (`registerContentPolicyGuard`) | The module that owns the type registers one guard from its init path; a second owner is refused, and a guarded type without one denies. |
| Durable job handlers | server `modules/jobs/JobHandlerRegistry` | Server composition captures a sorted core type snapshot per configuration before applying plugin handlers. HTTP-only entries derive the same snapshot from the core registration without installing process-wide worker contributions. The worker receives the executable registry and owns claims and recovery. |
| Official plugin routes/jobs/scheduler/proposal appliers | server `modules/plugins/host` | Built-in official plugins register synchronously through `PluginHostContext`; host wraps job handlers and proposal appliers with enablement checks. |
| Space-created initialization | server `spaces/spaceSeeds.ts` (`seedSpaceDefaults`) | Defaults are added to `seedSpaceDefaults`, called inside the Space-creation transaction; it must not commit. There is no hook registry. |
| Run-finalized side effects | server `runs` finalization service | Post-run finalization and task-board side effects are server-owned. |
| Proposal application | server proposal applier registry | Target modules own mutation logic; unsupported types fail closed. |
| Routing decisions | server `routing` | Single owner of deterministic `AgentRuntimeProfile` selection, scoring and fallback; see [`ROUTING.md`](ROUTING.md). |
| Runtime execution | server `runs` | Run create, execute/stop, top-level read/status/trace, post-run finalization/evaluation, internal execute, `agent_run` dispatch, and runtime context preparation are server-owned. |
| Runtime context boundary | server `runtimeContext` | The public gateway contract is the target boundary for Agent task/conversation context. Bounded one-shot retrieval, synthesis, embedding, reranking, rewriting, and similar owning-domain calls remain Provider tasks rather than entering the Agent context gateway. `runtimeContextEntrypoints.test.ts` keeps direct invocation entrypoints classified. |
| Bounded model invocation | server `providers` / ProviderTask ledger | Domain-owned bounded calls use ProviderTask policy, credential-spend authorization, Delivery/Snapshot and usage records; formal bounded work may have a `provider_task` Run. Agent loops use ACP through a Host daemon. |

## Current Boundary Status

- The route registry is the HTTP source of truth. Credential, Home, personal-view,
  and Files & Code routes are owned by `providers`, `frontendSupport`, and
  `projectFolders` as listed above. The `/context/build` route does not
  exist; Runtime Context HTTP is `/runtime-context/*`. Diagnostic manifests live under `/server/catalog*`; original-package Skill
  imports, review and bindings are owned by `skills`.
- The server boundary guard restricts bare runtime package imports and forbids
  web, sandbox, deployer, ops, migration-tooling, and ORM internals from
  `server/src`.
- Do not add `IntentRouter` or `TaskRouter`.
- `runtimeAdapters` is code-only; runtime evidence/process registration flows through
  injected ports implemented by `runs`.
- Runs do not import task-board internals directly; task-board side effects use
  run-finalized hooks/finalization services.
- Proposal apply dispatch goes through `ProposalApplierRegistry`; no hardcoded proposal-type
  apply chain remains.
- Files & Code routes are tree/file/git status/git diff plus draft-backed Save to Folder and restore-as-draft surfaces under `projectFolders`. There is no interactive agent-session execution over a Project Folder. Remote Locations round-trip through `hosts` `connectionRegistry` to the
  owning daemon's `@rainver/folder-read` package. Sent current-file state is
  owned by `sessions` as an immutable message resource and read through the
  `input_resource` System Actions.
- Frontend Home and personal views consume `frontendSupport`/`/me` aggregate read
  models instead of independently re-implementing proposal/activity/runtime logic.

Target modules keep owning proposal mutations through the server proposal applier
registry; unsupported proposal types fail closed.

## Guardrails

Run these after structural module changes:

```bash
cd server
pnpm run typecheck
pnpm exec vitest run test/boundaries.test.ts test/importRing.test.ts
```
