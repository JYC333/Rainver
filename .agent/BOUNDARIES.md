# Architecture Boundaries

Load this file for any task that changes structure, models, APIs, or agent behaviour.

---

## Data Boundaries

**B1** — The source repository must remain open-source-ready. It must not contain private instance data, real user memory, secrets, or deployment-specific config.

**B2** — Deployment-specific state lives under `RAINVER_ROOT` (host parent of `dev/`, `test/`, `prod/`) and the running instance root `RAINVER_HOME`: database, logs, config, secrets, storage, cache. It is never committed to source control.

**B3** — One deployment instance can host many spaces. Do not create one instance per user or one instance per space.

**B4** — Space is the product-level isolation boundary. Data in space A must
never be accessible to code running in the context of space B. The enumerated,
user-centred exceptions that carry content across it are recorded in
[SECURITY_AND_ACCESS_BOUNDARIES §8](architecture/SECURITY_AND_ACCESS_BOUNDARIES.md):
ADR 0013's `/me/retrieval*` path, which has no request-Space authority, applies
each source Space's read gate independently, persists retrieved content only as
re-authorized pointers, and grants no write authority to another Space; and ADR
0013 decision 9's capture relocation (`/captures/:activityId/relocation`),
which reads a capture the caller can already read as an active member of its
Space, without oversight, and writes it only where the caller holds Project
write access, under the source Space's copy-out setting for another member's
content; ADR 0041's file copy (`/me/files/:fileId/copies`), which writes a file
the caller holds in their own Personal Space again into a Project where they hold
write access, and shares no content row between the Spaces; and the person-scoped readers listed there (for example `GET /me/lists/:list`,
which reads each membership through that Space's own list, and `GET /me/agents`,
My Agents), which have no request-Space authority (the browsed Space is ignored),
answer each Agent only through its own Space's active membership and its content or
Room execution gate, name only Projects and Rooms the person reads there, and grant
no write or execution authority in any Space.

**B5** — `space_id` is required on every core data entity. Runtime Context acquisition and Delivery persistence require an explicit Space and reject cross-Space authority drift. The one exception among stored domain facts is `file_storage_accounts` ([ADR 0041](decisions/0041-shared-file-authority.md)): it describes a person's storage across Spaces, like a `users` column, and holds a quota and no content.

**B71** — ([ADR 0041](decisions/0041-shared-file-authority.md)) Only the
`files` module writes the tables of `server/src/db/schema/files.ts` and reaches
the object store. A stored file carries no visibility, access level or grant.
Its bytes are opened only for a use: the use's registered site (the module of the
object that shows the file) answers for this person and this version on every
request, and `serveFile` takes nothing but that answer. No route returns bytes
for a file, version, content or location id. The one other reader is a person
opening their own unfinished upload. Known content is recognised only within one
Space, and no answer, timing or refusal tells a person that content was already
stored. `boundaries.test.ts` checks the imports, the writers and who reads objects.

---

## User / Agent Boundaries

**B6** — User and Agent are separate models. A user is a person; an agent is an AI runtime. One user can own multiple agents.

**B7** — Users and agents have independent identity, permissions, and memory policies. Do not merge them into a single model.

**B8** — Standard Agents are reusable identities referenced by Projects through `project_agent_links`. Their optional `access_project_id` constrains content reads and scopes Agent policy to that Project; it grants no execution ownership or authority in another Project. An explicit owner-issued Room-only use grant may authorize execution there without admitting the retained Project's content; the execution predicate must never replace the Agent content read gate. Managed system Assistants retain `project_id` ownership. Project Folder selection is a per-Conversation execution input, not an Agent ownership class. Ownership affects visibility and permission inheritance.

**B8A** — Room speaking and execution identity is resolved per message. A
Room's creator and a task group's `manager_user_id` are lifecycle provenance,
not authority to substitute one human's retrieval visibility or CLI
subscription for another's. Each Room message creates its own collaboration
task and its Runs carry that message sender as `instructed_by_user_id`.
Room creation requires Project writer authority, every human roster member
must currently be able to read that Project, and revoking Project access also
revokes Room and Room-task reads. Room Run artifacts and proposals cannot widen
past the Run's `selected_users` boundary: they inherit the active Run grants
and remain subject to the Project ACL on every read.

---

## Memory Boundaries

**B9** — Memory is scoped long-term context, not raw business data. Raw input must enter `activity_records` first.

**B10** — The proposal applier is the only writer of active memory. An Agent's memory write applies directly only when it is a new version, carries full provenance, comes from a `manual`-origin session, and changes no reach — no wider visibility, no higher sensitivity, not about another person, not replacing human-authored content. Any write that changes reach, and any write from an unattended origin, is a proposal a person approves, **with one named exception: an Agent's persona entry**, below. Agent Memory (`scope_type = 'agent'`) is the Agent's own: `agent_id` owns it, a note carries the Room it was learned in — null only when the Run speaks in no Room and the person who set it going is the Agent's owner, which is the direct-chat case — and is delivered only to an audience that Room's active human members already contained, and widening a note means promotion to Project Memory as a proposal. A persona entry has no origin Room and is delivered everywhere by design except across B8's retained-Project isolation boundary, and isolated Runs are refused global persona creation/revision at both direct and proposal accept entry points regardless of owner approval; historical foreign-Project Run provenance also excludes persona from delivery. Within that boundary it inverts the origin test for the reason ADR 0003 §5 and ADR 0017 §1–§2 give — a `manual` turn proposes it and only the Agent's owner may accept, and unattended work the Agent's **own owner** set going applies it, recorded for the owner with what it replaced and reversed in one step, while work anyone else scheduled is a proposal for the owner like their turn would be — and it is the only place that inversion holds; ADR 0003 §4 records the residual Room crossing that follows as accepted and bounds it there. There is no cap on how much may be remembered — the volume mechanism is a circuit breaker that pauses one person's writing in a session and raises it as a fault, never a queue of writes to approve. Memory is never a black box: every entry shows its provenance and version chain, and a person archives or restores their own directly, without a proposal.

**B11** — Successful reads of registered content are written to
`content_access_logs` only when the viewer differs from the resource owner.
One reading of an Artifact's file takes many byte requests; it is one record per
viewer and Artifact in ten minutes.
The resource owner is the only default reader of that log. Audit records can
feed health experiences, but never bypass domain read/write governance.
Agent reads on a person's own behalf are attributed separately in
`agent_data_read_logs` ([ADR 0030](decisions/0030-plugin-agent-data-access.md));
that store never relaxes this cross-person rule and never holds content.

**B12** — External chat capture (e.g. conversation imports) must create activity records first, not active memory.

## Digest / Interest Boundaries

**B54** — Serendipity feedback must never write back to the interest profile.
The material the serendipity section surfaces is low-interest by construction,
so any feedback path from it into interest weights or coverage shrinks the
quota monotonically until the reader is back inside the bubble — and nothing
looks broken while it happens. Serendipity feedback may drive only rotation
cooldown on the surfaced domain and the reader's manual blocklist. The interest
profile and the serendipity quota are two states that never write to each
other. `server/src/modules/interestProfile/` must not read serendipity signals.

**B55** — Serendipity gaps are computed against the code-owned domain skeleton,
never against the reader's own coverage distribution. Do not use that coverage
as the reference frame. "Not yet encountered" would only be drawn from material
their own sources already surfaced, and the source pool is itself a product of
their interests. The skeleton's independence from the reader is the property that makes it work, and
is also why cold start needs no special case.

**B56** — Per-user reading state leaves the individual only as an anonymous
aggregate. Raw per-user reading records must not enter any shared read model,
digest, or team report.

## Relationship / Provenance Boundaries

**B12A** — Route durable links by meaning and endpoint shape:

| Link meaning | Canonical writer/table |
|---|---|
| Both endpoints are `space_objects` and the edge is part of the durable graph | `object_relations`, owned by the `ontology` module. Governance is declared per link type **and endpoint pair**, not per table: `supports` between two Threads is direct-write working structure, while `supports` between two Claims is a reviewed assertion ([ADR 0012](decisions/0012-ontology-ownership-and-language-alignment.md) decision 3) |
| Curated KnowledgeItem/Claim citation or supporting evidence | `knowledge_item_sources` / `claim_sources`; citation lineage is not a canonical semantic graph edge |
| Accepted asymmetric lineage with a non-object endpoint | `provenance_links`, or the owning domain's dedicated `*_sources` table |
| MemoryEntry-to-MemoryEntry semantic relationship | `memory_relations`; its relation vocabulary is frozen and must not expand into general provenance |
| Candidate/context Evidence association | `evidence_links`; it is not accepted provenance or the canonical object graph |
| Working-note navigation | `note_links`; it is a UI link, not canonical graph authority |
| Relation-card source citation | `relation_source_links`, with exactly one activity, SourceItem, Evidence, or external target |

Do not dual-write the same semantic edge to multiple tables. Do not add another
generic relationship/provenance link table; extend the canonical table or add
a narrowly owned domain join table only when its lifecycle is genuinely
different. A join table whose columns and vocabulary duplicate
`object_relations` does not qualify — differing endpoint tables is not a
lifecycle difference.

**B72** — Source lineage is of text that is in a body, and one unreadable
Source in it withholds the whole Note (`sourceLineageReadable`). A quote that
a person puts into a Note as a reference to an annotation is not lineage: the
body holds its id (`readingExcerpt`), no `provenance_links` row is written, and
only `ReaderNoteExcerpts.list` tells a reader of the Note what it stands for,
one by one. To a model only `reader/agentReading.ts` gives such a quote (B73). No other path
may deliver a quote from `reader_note_excerpts`, and
no server code writes its words into a body. What an Agent writes from a Source,
and text captured from one, stays lineage.

**B73** — What a person kept in a stored file (annotations, comments, references
in a Note) reaches a model only through `reader/agentReading.ts`: the Space's model
egress held until the commit, the document and the annotation readable by the
instructing person now, the quote proven against the file, and the release
recorded for its Run. An Agent writes there only in a person's own direct turn,
privately, and what a model wrote says so (`origin`). A question from the reader's
panel sends only what its preview showed, and its words are kept nowhere
unless the person saves the answer. Until they are forgotten the content gate
withholds that Run from every read of Runs, its owner's and oversight's too
(`withheldPredicate`); only the question's own reads show them, to who asked. No
job tells what it says, and what it cost counts for whoever oversees spending
without naming the Run to them.

**B12B** — Polymorphic link rows are not proof that an endpoint still exists.
Every writer validates endpoint space/access through the owning module, and
every reader must tolerate deleted or inaccessible endpoints without treating
the link as canonical object existence.

---

## Ontology Boundaries

These invariants are accepted in
[ADR 0012](decisions/0012-ontology-ownership-and-language-alignment.md) and
[ADR 0011](decisions/0011-inquiry-domain-model.md), and are enforced in code.
`test/ontologyRegistry.test.ts`
and the `space_objects` writer guard are what keep them enforced; a new domain
joining the ontology registers into the same registries rather than
re-implementing the rules.

**B12C** — Within a domain that participates in cross-domain semantic
relations (ADR 0012 decision 4), a table becomes a `space_objects` row only
when it is an **aggregate root**: it has independent identity, is referenced by other
domains, or needs its own visibility. Revision histories, event streams, typed
state rows, per-user working state, and internal configuration are not objects
— they are internal structure of an aggregate and stay domain-private. Project
domain aggregate roots (Inquiry Thread, Experiment, Decision Case) are
`space_objects` rows; their internal tables are not.

**B12D** — A field belongs on `space_objects` only if a **cross-domain
mechanism reads it**. "Every domain has this field" is not a reason. The root
carries identity, visibility/access level, ownership, project scope,
created-by provenance, and archive/delete timestamps, because the read gate,
retrieval, graph projection, and provenance queries read them. Domain
lifecycle state (`status` and its state machine) belongs to the owning
extension table.

**B12E** — The root is ignorant of its subtypes. `space_objects` must not carry
constraints, defaults, or predicates that branch on `object_type`. A change
that requires editing a root-table constraint to add a domain is the signal
that the field is misplaced under B12D.

**B12F** — Behaviour-determining ontology definitions live in **code**:
`object_type`, `link_type`, per-link-type governance level, endpoint
constraints, and interface declarations. Each requires an implementation to
honour it, so it is declared in a registry that modules — including plugins —
register into, not in per-space data. Presentation- and
organisation-determining definitions live in **data**: `object_profile`, field
schema, UI config, retrieval policy, and relation hints. Their absence
degrades presentation; it must never produce incorrect behaviour. Closed-set
validation is the registry's job; the database keeps only format constraints.

**B12G** — Participation in a cross-cutting mechanism is declared as an
**interface** in one registry (`ContentAccessible`, `Retrievable`,
`Graphable`, `Evidenceable`, `ContextIncludable`, `CardSourceable`,
`ProvenanceSourceable`, `Governed`). Its subject is
an **Entity** — `space_objects` subtypes and independent roots such as `run`,
`proposal`, `artifact`, `activity_record`, and `task` alike. A domain does not
have to be a `space_objects` row. Each interface states its
own declaration granularity: `ContentAccessible` is declared once for
`space_object` and covers every subtype, `Retrievable` is declared per
`object_type`. **Do not add a parallel per-mechanism type list.** Every
declared interface must have an implementation, asserted by test.

A client-facing copy in `packages/protocol` is the one sanctioned duplicate:
the registry is server-side and holds SQL (table names, status columns, access
predicates), which the client-facing package must not import. The copy is
allowed **only with a server-side test pinning it to the registry** —
`NOTE_LINK_TARGET_TYPE_VALUES` and `NOTE_PROJECT_ROLE_VALUES` are the pattern.
A copy without that test is a violation, not a shortcut: a hand-maintained list
drifting from its backend. Do not ship a copy without that test. The
test is the entire difference between a projection and a fork. Prefer no copy
at all where protocol already owns the declaration — the Note selection bar
reads the same protocol-owned object bindings as `systemActionsForObjectType`
through `objectActionIdsForType` and keeps only its own wording.

**B12I** — The `ontology` module owns the ontology's own definitions and
storage: the Object Type / Link Type / entity registries and their interface
declarations, registry-backed validation, polymorphic status resolution, the
`space_objects` / `object_relations` / `space_object_profiles` tables, the
shared endpoint and governance checks every write to them calls, and the
creation of ontology-object proposals. Domains keep their own read and write
sites on those tables and call the shared checks (ADR 0012 decision 3); the
`object_relation_create` applier, for one, lives in `knowledge`. `ontology`
does **not** own the tables of the domains that register into it — those
modules register their own entities and supply their own implementations, as
with `ProposalApplierRegistry`. `ontology` must never take ownership of a
domain table merely because that domain is registered.

Where a shared concern genuinely spans both — proposal creation, Claim lookup —
it is passed in as an explicit seam rather than duplicated or absorbed, so the
dependency direction stays visible.

**B12H** — Ontology objects owned by a Project carry a non-null
`primary_project_id`. The content read gate's scope predicate treats a null
project as "no Project restriction", so a null value silently bypasses Project
membership. This cannot be a root constraint — it would have to name which
subtypes are Project-owned, and B12F forbids the root from branching on
`object_type` — so it is enforced at the single write path below, with a test
asserting no second write path appears. Any projection over `object_relations`
must not expose pre-filter counts or near-miss signals for edges whose
endpoints the viewer cannot read.

`space_objects` rows are written **only** through `db/spaceObjectWriter.ts`,
which is where these creation-time rules live: `requiresProjectScope` per
entity, validated `visibility` / `access_level` (defaulting to `space_shared`),
title truncation at the column width, at least one of user / agent / run
provenance, and a registered ontology `object_type`. A rule enforced at eleven
call sites is a rule that will be missed at the twelfth, and the miss is silent
— it produces an object readable by the wrong people or traceable to nobody. A
guard test fails if any other code writes the table. Reads follow the same
shape: a visibility rule applied to a list route and not to the shared
single-object lookup behind the mutations is not a rule, because a caller can
then mutate what it cannot see.

---

## Execution Boundaries

**B13** — Every file-capable runtime-adapter invocation crosses the typed host
daemon boundary. Callers may send runtime/adapter/workspace identifiers, an
argv the control plane rendered from an adapter spec, and an isolation policy —
never a host path, an image, or an ambient environment map. The daemon resolves
the executable itself, never from a path in the frame: a managed installation
from the manifest of the copy it installed, an `own` installation by the
server-rendered command name through the child's own `PATH` (ADR 0016 §7).
Deterministic Verification Engine checks use the
separate `command_run` frame: it carries a server-defined command and one
workspace identity, with no shell, no ambient environment, no provider channel
and a minimal environment. Strict commands have no network. Trusted commands
run natively with the machine's network, except that one with a read-only
workspace or attachment gets a namespace without network or does not run.

Sources collection code uses the separate Sources-only Host contract in
[ADR 0026](decisions/0026-sources-isolated-request-execution.md): no workspace
mounts, credentials or caller-selected host paths, and no direct network on
either trusted or strict Hosts. Missing namespace/resource capability refuses
execution; the ordinary Run proxy and old handler patches are not fallbacks.

A Run that cannot reach past its workspace is
the strict Host's namespace (ADR 0016), not a behavioural probe.

**A verification recipe is code, and it runs on the host that holds the
workspace.** Its argv comes from a `ValidationRecipe` or a Task's acceptance
criteria — both authored by Project writers — so dispatching a Task to a paired
host runs a Project writer's command on the owner's machine. On the built-in
host the per-Run namespace bounds it; on a paired host it runs natively, or in
B13's namespace, which is the same trust that host's owner already extends to Runs dispatched there.
Say so where a recipe is authored; do not treat a recipe as inert data.
Commands run before a click on Merge only for a batch made solely by a person
who has already published an automatic merge that passed exactly those commands
on that Location and Host; changed commands wait for that person's click. A strict host constructs an empty-root namespace per request
and fails closed on workspace, namespace or connection failure; the application
server has no subprocess fallback and no vendor CLI of its own.

**B14** — Runtime Context Delivery is the only model-visible context input for
an Agent Run. Every Agent Run — on the built-in Server Host as much as on a
paired one — is authorized, planned and recorded by the server's Runtime
Context Gateway before dispatch, and its semantic sections are projected into
ACP's single user-prompt channel, which has no separate system-message role
(ADR 0016). A Run dispatched without that Delivery fails as
`runtime_context_authority_missing`. The `rainver` work surface is a separate
reachability, not a second context channel: it is how a Run takes live
governed actions, not where a runtime fetches its context from. Adapters may
render an accepted Delivery at their invocation boundary but must not fetch,
reorder, rebudget, cache, or copy it into vendor context files. Vendor control files used solely to disable an
unsupported runtime feature may exist only in the private execution sandbox;
real Project Folder files such as `CLAUDE.md` and `AGENTS.md` are never runtime
context outputs or sources of truth.

**B15** — Formal agent runs (automated, tracked, sandbox-enforced) must go through Rainver managed mode. IDE plugin usage is assist/manual mode — it is not tracked the same way.

**B16** — The control plane runs on Linux/WSL/server. A personal desktop may
serve as a trusted execution host under ADR 0016, subject to supported host
platforms; it is not another control plane. A native desktop app is a
launcher/control panel. See [ADR 0005](decisions/0005-desktop-runtime.md).

---

## Project Folder Boundaries

**B17** — Control-plane-mediated Project Folder access must go through `PgProjectFolderRepository` / `PgRunSandboxManager` and `PathPolicy`; server-side adapters must not resolve host paths. An ACP process accesses files directly inside the workspace mounted by its execution Host: the built-in strict Host bounds that access with its per-Run namespace, while a trusted paired Host uses native OS permissions without namespace containment (ADR 0016, B62/B64).

**B18** — Sandboxes are short-lived execution areas. Long-term records are: artifacts, diffs, logs, and approved proposals. Sandbox directories may be cleaned up after artifact collection.

**B19** — No Agent writes a real checkout beyond the authority its execution grants. New isolated Host contracts use the worktree/integration rules of [ADR 0029](decisions/0029-isolated-execution-workspaces.md); the legacy execution paths below remain until each contract migrates. A Run the server executes itself (a non-CLI Run in a server-side sandbox, `projectFolders/sandbox.ts`) never touches the checkout: read-only work uses an OS-enforced `read_only` namespace, and a change goes `logical Project Folder → server WorkspaceLocation → isolated clone → agent execution → validation → diff → code_patch proposal → approval → apply patch` (ADR 0017 §1, real checkout). An Agent run by an execution host (ADR 0016) — the built-in host or a paired one — writes its Location directly, bounded by Project write authority and the host's isolation (B63): a Conversation turn in place, a Task Run in its own worktree whose change reaches the checkout when the Task is done (ADR 0016 §11, B65).

**B19A** — Files & Code reads are policy-gated. `project_folder.read` is enforced for tree, file, git status, and git diff. Protected-Folder, external-root, restricted/protected, full-diff, and secret-like reads force durable audit records.

**B19B** — Human File-page edits are draft-backed, not an Agent or Proposal mutation. A Project writer may autosave only bounded text content to an owner-scoped recovery draft; Save to Folder is the sole canonical file write and requires the exact draft version, existence/hash check, PathPolicy, secret/symlink/traversal guards, durable `project_folder.apply_patch` audit, and short-lived preimage capture. History is restore-as-draft only; there is no direct browser-content or user-facing rollback path. A remote Location requires its owning online Host.

---

## Skill, Tool And Workflow Boundaries

**B20** — Imported Skill review and scoped enablement use the canonical
proposal appliers. Package bytes are immutable; local overlays cannot grant
trust or bypass binding approval. New content requires a new reviewed package.

**B21** — Tools / System Actions are code-owned operations with registered
contracts, gates and tests. Procedural Skill text cannot register or authorize
an operation; Workflows enforce process order separately.

**B21A** — Open Skill imports are untrusted external packages whose approved,
immutable snapshot remains the source of truth for that package's procedural
content. Rainver may fetch, inventory, hash, risk-scan, review, bind, pin,
and deliver package files, but it must not canonically re-represent their
instructions, execute scripts, install dependencies, load server/plugin code,
write active memory, or auto-enable a Skill binding. Vendor declarations of tools,
hooks, scripts, dependencies, or MCP servers are requests only and grant no
callable or execution authority.

**B21B** — Runtime skill files for Claude Code, Codex, OpenCode, and future
ACP runtimes are generated artifacts, not a second content authority.
Rainver owns package provenance and snapshot identity, trust and policy,
scope/Agent binding, pinned-version selection, runtime compatibility, Runtime
Context Delivery authorization, and audit. Runtime Context resolves the original
Skill library files through one selection path. Adapter materialization must
retain their identity and authorized Delivery references.

---

## Frontend / UI Boundaries

**B23** — The frontend is not an admin-only console. It is the primary user-facing product surface including personal use (capture, review, knowledge reading, assistant chat). Design for non-technical users.

**B24** — Raw capture inputs (quick thoughts, inbox drops, file imports, chat captures) must enter via `ActivityRecord` first. Editor-owned user documents such as Notes and diary entries are durable product documents, not raw input records, and may write their owning domain tables directly. A file a person imports into a place they name is such a document, not a raw capture: it goes through the `files` module (B71), and no `ActivityRecord` stands in front of it. Any extraction from those documents into Memory, KnowledgeItem, Runtime Context acquisition, or FlashCard must still go through the proposal/sources flow. KnowledgeItem rows must not automatically enter Memory or an accepted Runtime Context Delivery.

**B24A** — The Activity Inbox holds pointers, never content. Any module that wants user attention delivers a clearable notification row into `ActivityRecord`; the content itself lives in that module's own reading surface (e.g. Sources-derived digests read in Library, not in Inbox). Inbox rows disappear when handled; the underlying content stays where it lives and remains revisitable from its owning surface.

**B25** — Files & Code (file browser, diff viewer) is for Project Folder operators. It must not be shown as the primary entry point for personal-use features (capture, review, chat).

**B26** — Git diff review is approval-oriented, not merge-tool-oriented. The UI must show attribution (which agent run produced the diff) and make accept/reject the primary actions. Inline editing in the diff view is not supported in v1.

**B27** — Server status (RuntimeStatusBar) must always be visible in the shell. It must not be hidden behind a settings page. Degraded/error states must be immediately apparent to the user.

---

## Execution Host Boundaries

See [decisions/0016-control-plane-execution-hosts.md](decisions/0016-control-plane-execution-hosts.md).

**B62** — An instance is one control plane plus N execution hosts, modeled as
Machine → ExecutionHost → WorkspaceLocation → logical ProjectFolder. There is
**one** execution host implementation — the `rainver-host` daemon — running in
one of two trust modes, chosen at registration and never per Run. **Strict**
is the instance's built-in host, the daemon inside the `sandbox-runner`
container: every Run is wrapped in a fresh rootless bubblewrap namespace built
from an empty root and an explicit bind allowlist. The vendor CLI's own
sandbox is *intended* to be relaxed inside it so there is exactly one boundary,
and the daemon does that for Codex by writing `sandbox_mode = "workspace-write"`
into the copy's `config.toml` before spawn. `RAINVER_STRICT_SANDBOX=1` is still
exported for anything downstream that reads it. A
nested vendor sandbox does not fail. It stacks a read-only policy over the Run's own workspace
(ADR 0016 §2) unless that config.toml switch is present. **Trusted** is a paired
personal machine: native process spawn, no namespace unless a Run or command
has a read-only workspace or attachment (ADR 0016 §3), the machine's own login
state (from B68, reached through the Agent's own runtime profile rather than
the machine's `HOME`) unless the Run carries an explicit ModelProvider binding
(see B67). Host liveness and Location `execution_ready` are separate facts,
for the built-in host as much as a paired one — it is a daemon connection, not
an in-process boundary, and must not be reported permanently online. Do not
weaken strict isolation to make the two modes look uniform, and do not claim
trusted execution carries guarantees it does not have. The daemon protocol is the only execution path. Do not add a second one — an
in-process CLI spawn, a per-runtime tunnel, a container-per-Run — without a
decision superseding this.

**B63** — Two safety models, one per trust mode (ADR 0016 §3). A **paired**
host accepts Runs and serves live Folder reads only for its own registered
owner: there is no multi-user sharing of someone's machine, and a dispatch or
`folder_read` request whose caller is not that owner must be rejected before
any job or read is sent. The **built-in** host has no owner and serves every
Space of the instance: it accepts a Run from anyone with write access to the
Run's Project, and what makes that safe is the per-Run namespace the daemon
builds — not ownership. Do not extend owner-only to the built-in host (it has
no owner to check), and do not extend Space-authorized dispatch to a paired
one (its safety is not a namespace).

Managing a host is a separate question with a separate answer: installing a
runtime on the built-in host, logging a copy in or out, removing or upgrading
one is instance-admin work, because there is one copy per instance and every
Space spends it. Members see what is installed and whether it is logged in,
because that is what says whether their Run can run there at all.

**B64** — The control plane never resolves, mounts, or reads a filesystem
path on a remote host. A remote WorkspaceLocation's `root_path` stays null;
only a daemon-reported `display_path` may be stored, and it is UI-display
data, never used for access control, mount resolution, or identity. A Folder
is logical and may have multiple Locations; no old Folder host/path column may
be reintroduced.

**B65** — New isolated Conversation/delegation contracts follow [ADR 0029](decisions/0029-isolated-execution-workspaces.md): execution is in a Host-owned worktree; completion intent, Agent checks on an exact saved tree and controlled integration precede its final answer, with independent durable cleanup. Native-session publication is an authorized Operation Core command issued by the active Agent. A Host-checked publication blocked by the target lease may hand off that exact checked tree, target and plan to the controlled integration Job before the Run ends (ADR 0029). The Job requires successful Run completion and rechecks current authority and Git proof; it cannot start another Agent. A person's own background merge may be carried out by that Job without an Agent only on the Folder's declared command checks, run by the server on the exact candidate; anything needing a decision or repair goes to the original conversation Agent (hosts.md, "Automatic background merge"). A serial delegated writer may continue in its coordinator's conversation workspace under the Host's exclusive worktree lease but never prepares or publishes that batch; a read-only delegated review may read that worktree only through an enforced read-only mount at a frozen, Host-verified commit; parallel or otherwise unproven placements keep isolated forks (ADR 0029, "Delegated workspace placement"). Publication terminal values (`merged`/`no_changes`) establish landing, not temporary-resource release. New landing records carry the existing integration identity into cleanup; only confirmed reclamation completes a temporary lifecycle, and an active publisher never waits for its own cwd to exit. Current lifecycle-managed primary conversation workspaces are retained for reuse. Legacy contracts retain the following behavior.

On an execution host a change lands without a per-change approval.
A Conversation turn edits its Location in place. A Task Run's change reaches
the main branch only when its Task is done — by automatic acceptance, a
person, or its Agent — merged onto the main branch's tip and verified by the
Task's own checks, and then only by fast-forward (ADR 0016 §11). Do not wire a host Run's diff into the
code-patch proposal apply/rollback machinery: that machinery belongs to Runs
the server executes itself (B19).

**B67** — For a Run bound to a ModelProvider, **backend selection comes only
from what the control plane injects for that binding.** State the rule that
way round: the executing machine contributes nothing to which backend,
credential, or upstream the runtime reaches, and a denylist of forbidden
variable names is not a sufficient reading of it. In scope are both halves of
how a CLI runtime picks a backend:

- **Environment** — vendor key and endpoint variables (`ANTHROPIC_*`,
  `OPENAI_*`), alternate-backend selectors (`CLAUDE_CODE_USE_BEDROCK`,
  `CLAUDE_CODE_USE_VERTEX` and their cloud credential/region companions), and
  egress variables (`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`
  and lowercase), which decide where the injected lease token actually
  travels. These are examples of the rule, not its definition.
- **Ambient config and auth state** — the runtime's own on-disk profile
  (`HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_CONFIG_HOME`, and a
  runtime's settings file that can itself export environment). Pointing the
  run at a control-plane-provided profile directory is part of the binding,
  not an optional extra. Exactly one place does that: **the daemon, on the
  host that runs it** (ADR 0016). Nothing on the control plane materializes a
  profile. There is no broker temp HOME and no server-side sandbox cwd to
  write into, because a CLI does not execute here.
  The daemon creates a per-(Agent × container × adapter × provider) profile
  directory (B68) and sets every state-root variable the runtime's login spec
  names so the vendor's config resolves inside it, for both host kinds alike.
  Forwarding a path the control plane knows satisfies nothing, because the
  control plane knows no host path (B64) — profile isolation is established
  where the run executes or not at all.

Two failures this prevents, both silent: a selected provider shadowed by
machine state, so the Run's recorded `model_provider_id` is a lie; and a
subscription login converted into API billing by a leftover key. A Run with
**no** binding is not affected by *this* rule — it keeps using the machine's
own login state and the machine's own environment, including `HOME`, so its
`~/.gitconfig`, `~/.ssh` and proxy variables stay reachable. What it does get
is a **state root** of its own: every host-bound Agent run, bound or not, runs
in a runtime profile keyed by Agent × container, reached through that
runtime's own state-root variable (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, the XDG
roots) rather than by moving `HOME`, with the machine's login referenced from it.
That is a memory boundary, not a backend one — see B68. What such a run does
drop is the vendor credential variables **the launched runtime reads** that a
machine may have lying around, for this rule's own second reason: a leftover
key would bill an API account instead of the subscription the profile was just
given. Per runtime, not one list for all, so a Task run on Claude Code keeps
the `GOOGLE_*` variables its gcloud toolchain needs.

Enforcement is the daemon's, on every host, because every CLI run is a daemon
run: its spawn environment and profile-directory selection are the point where
this holds, and they implement it:
for a bound run the daemon rebuilds the environment from an allowlist and
points the runtime at a control-plane-provided profile. A run with no binding
still inherits the machine's environment — minus only the vendor prefixes that
would move a runtime's state root back out of its profile or hand it a
credential the control plane did not choose (B68). That is the default. Neither path may be loosened into
a wholesale ambient inherit for a bound Run. See
[ADR 0008](decisions/0008-credential-channel-isolation.md) for the channel
isolation this protects and [ADR 0016](decisions/0016-control-plane-execution-hosts.md) for the binding
that makes it reachable remotely.

**B68** — On an execution host, a vendor CLI's own state — its login, its
session store, and whatever it remembers on its own — belongs to **one Agent in
one container**, never to the machine. Every host-bound Agent run, bound to a
ModelProvider or not, runs in a runtime profile keyed
`agents/<agent_id>/<container_kind>/<container_id>/<adapter>/<provider|ambient>`,
where the container is the Conversation for a Room turn, a direct chat in a
Project, or a dedicated personal chat that requires its own private Session.
Other direct chats are scoped to their owner. Workspace runs use the WorkspaceLocation. Two Agents on one machine, and one
Agent in two Rooms, share none of it. The machine's login still serves them
all: it stays in one login home per host × installation (an added account is its
own installation and its profiles end in `ambient.<id>`), reached through the
vendor's separate credential-directory selector when declared, otherwise a
credential-file link. When the account depends on its absolute path, the
link can be a process-local, read-only mount of the declared files at their
original paths over private Agent state. A native selector shares the vendor's credential writes
and refresh locks without sharing sessions or auto-memory. A CLI version that
keeps its login inside the store that also holds its sessions (OpenCode 2.0.0
and later, `login_embedded_since`) has neither, so its native login serves no
Agent: the store is not shared, exported or mounted, and such an Agent needs a
ModelProvider binding. The profile is
reached through that runtime's own state-root
variable rather than by moving `HOME`, so an unbound run keeps the machine's
git and ssh configuration — never copied, never passed through a subprocess
environment
([ADR 0008](decisions/0008-credential-channel-isolation.md)), and never read by
the daemon. A host-bound runtime whose registry entry declares no login/state-
root boundary is refused: running it in the managed installation's shared home
would violate this boundary, while moving it into an empty profile would break
authentication. Profiles are archived, not deleted, when an Agent
leaves a container, and cleared on demand by
`POST /api/v1/agents/:agentId/host-state/reset`.

This is a *memory* boundary and it is the substrate half of
[ADR 0003](decisions/0003-memory-proposal-flow.md) §6: Rainver owns an Agent's
identity and its distilled Memory, and the CLI's own auto-memory stays
delegated scratch that is never read, synchronized, reviewed, or promoted into
`memory_entries`. Do not confuse it with B67, which is about which *backend* a
run reaches: an unbound run keeps the machine's environment and B67's closing
rule stands, minus the vendor credential variables that would spend an API
account instead of the subscription this profile was given.

## Mobile Boundaries

**B28** — Mobile is a thin client. Agent execution always runs server-side (or, per ADR 0016, on a registered execution host acting on the control plane's behalf). The mobile client must never attempt to run agent code locally.

**B29** — Quick capture on mobile must work offline. The client must queue the ActivityRecord in IndexedDB and sync when the connection is restored.

**B30** — Card review on mobile must pre-fetch the next N due cards so review can continue without a live connection.

---

## Sync Boundaries

**B31** — All model primary keys must be UUIDs (or equivalent globally-unique strings). Auto-increment integer PKs are not allowed — they break sync across devices.

**B32** — Sync must never overwrite user data without explicit conflict resolution. Sync conflicts surface in the UI; the user decides. Memory changes through sync still require the proposal → approval flow.

---

## Resilience Boundaries

**B-R1** — `Run.status` includes `degraded` in addition to `queued|running|cancelling|succeeded|failed|cancelled|orphaned|waiting_for_review|waiting_for_dependency` (`RUN_STATUS_VALUES`). A run is `degraded` when it completes but with partial or compromised quality — the output is accessible but flagged for user review.

**B-R2** — `Run.mode` includes `live` (real execution, persists changes) and `dry_run` (preview, no persistent changes, artifacts not saved).

**B-R3** — Artifact export is explicit: every artifact has `content` and/or one file: a stored one (`file_version_id`, B71) or one at a relative `storage_path`, never both; `GET /api/v1/artifacts/{id}/export` returns a file download. Artifact files live in persistent storage (`<RAINVER_HOME>/storage/artifacts`, overridable by `ARTIFACT_STORAGE_ROOT`), not sandbox working directories.

**B-R4** — `Proposal` has explicit temporal fields: `created_at`, `reviewed_at`, `review_deadline` (soft, optional), `expires_at`, and computed `expired` (true when `expires_at` passed and status is still `pending`). `urgency` field (`low|normal|high|critical`) affects sort order.

**B-R5** — All temporal fields are explicit on Run: `created_at`, `started_at`, `ended_at`, `scheduled_at`. No derived timestamps.

---

## Module / Plugin Boundaries

**B33** — Server modules should prefer shared gateway/db/protocol helpers over direct cross-module coupling. Cross-domain imports are allowed only when they express an explicit product boundary recorded in the relevant architecture doc or ADR, and they must not bypass the owning module's public route/service boundary. A read predicate that more than one domain needs belongs in `modules/access/`, not in the domain the data is named after: `runReadSql` / `proposalReadSql` / `artifactReadSql` / `runInheritedReadSql` are read by tasks, projectWork, agentGroups, sources, plans and frontendSupport. Do not import them from `runs`. That is the coupling B33 forbids. The canonical `runs`, `proposals`, `artifacts` and `projects` repositories still compose the same pair by hand beside their own predicates rather than calling these — recorded at the helpers' own definition. A term added to one of them does not reach every reader.

**B34** — Every server module's HTTP routes must live in `server/src/modules/<module>/routes.ts` and be mounted through `server/src/gateway/routeRegistry.ts`. Official plugin package routes live under `plugins/official/<plugin_id>/server/src/`, are compiled into `server/dist/official-plugins/<plugin_id>/`, and are mounted only through `PluginHost` after core `SERVER_MODULES` and before the catch-all. Routes must not be registered directly in `server.ts`, `index.ts`, or ad hoc shared API files.

**B35** — The server route registry (`server/src/gateway/routeRegistry.ts`), official plugin descriptor registry (`server/src/modules/plugins/registry.ts`), official plugin package loader (`server/src/modules/plugins/builtInPlugins.ts` and `server/src/modules/plugins/packageLoader.ts`), and frontend module registry (`apps/web/src/modules/registry.ts`) are the single sources of truth for which core and official optional features are active. Official plugin frontend page source lives with the plugin package under `plugins/official/<plugin_id>/web/src/`; it must not import `apps/web/src` directly. The frontend manifest catalog imports declared package views at build time and the shared `PluginSlot` supplies host APIs. Do not hardcode route lists or nav items elsewhere.

**B36** — Frontend module pages must use `React.lazy()` entry points. A module must not be eagerly imported in `apps/web/src/App.tsx`, `apps/web/src/AuthenticatedApp.tsx` or `apps/web/src/core/Shell.tsx`. This preserves Vite's ability to produce separate chunks per module for build-time exclusion.

**B37** — `planned: true` modules must have a working stub page (not a blank component, not a 404). The stub must name the feature, state that it is planned, and reference the relevant `.agent/modules/` doc.

**B51** — Official optional modules are gated at the operation/contribution level by DB-backed operation enablement (`operationPluginEnabled`, applied by the operation core and the plugin lifecycle), not by conditionally registering core server modules. `PluginHost` activates only manifest-based operation packages; a plugin has no raw route, database or job-queue port, so its operations are reached through the action catalog. Plugin job handlers and proposal appliers must fail closed when disabled, and scheduled tasks must fan out only to enabled scopes. Frontend entries with `source: 'official_plugin'` must overlay their `enabled`/`visible` state from `GET /api/v1/plugins/effective`, not from static values.

**B52** — The Skill library (`server/src/modules/skills/`) and Official
Optional Modules (`/api/v1/plugins`) are distinct. Catalog YAML under
`catalog/capabilities/` is diagnostic and must not be executed. A product plugin
is a feature package; importing procedural content never loads plugin code.

**B52A** — Skill, Tool / System Action, and Workflow have separate authority:
a Skill is procedural content; a Tool is a registered, gated operation; a
Workflow is a server-enforced process. Research stage tags are pipeline-owned
identifiers, not Skills or callable registrations. The required Work Skill is
a code contract, not an optional library package.

**B53** — Plugin settings and enablement state must be scoped exactly as declared in the descriptor's `scope` field: `space` uses `(plugin_id, space_id)` and requires space owner/admin for writes; `user` uses `(plugin_id, user_id)` and follows the user across spaces. Space-scoped plugin state for space A must never be readable or writable in the context of space B, and user-scoped plugin state must never be readable or writable by another user. The plugin guard must check both plugin existence and descriptor scope. A Project-level operation package (`project_binding: 'required'`) additionally reaches a Project only through that Project's `bound` binding, checked by the host for every entry (fresh call, replay, proposal apply, `proposal.accept` receipt replay and result release, including every reader of a shared result) together with the Project's own read/write gate and, for an Agent, its Run's Project; enablement never stands in for a binding, and unbinding or disabling never deletes plugin data.

---

## Runtime Adapter Boundaries

**B38** — The Rainver core is runtime-agnostic. OpenCode, Claude Code, Codex, Cursor, and any other vendor CLI are optional runtime adapters, not the foundation. Core features (memory, knowledge, flashcards, activity capture, proposals) must work without any coding-agent runtime installed. Assistant chat is an `agent` Run and, like every autonomous multi-turn turn, executes through the ACP runtime on an execution host (ADR 0022): it needs a logged-in CLI copy on some host the person can reach — the built-in Server Host's managed OpenCode by default — but depends on no vendor in particular, and the server keeps no in-process Agent loop to fall back to.

**B38A** — An authenticated browser account and its active WeChat binding
invoke the same managed Assistant in the owner's dedicated, project-free
primary Personal Space Session. Additional browser-only private Sessions use the same owner and Assistant checks and cannot be selected or delivered by WeChat. Both resolve the Agent and Session from the account. This turn uses the personal Assistant with no Agent-specific tool
permission overrides and runs inside the existing direct conversation tool
allowance. Browser personal turns may use existing managed search tools within
the owner’s Personal Space when that Space enables model egress.
A Web personal turn may read, through `personal.account.read`, what its
instructing owner can read: account selectors and the catalog reads that share
one function with the owner's browser routes, run live as that owner inside
the launch's transaction. Every result is shown to the owner, and the receipt
keeps only the selector and counts. A row returns to the runtime only by its
trusted source Space (the request Space of a Space-confined read, or the row's
own Space for an account-wide read): any Space the owner is an active member
of — Personal, Team or Household — under that Space's own existing model
egress setting, judged live at each read with no per-turn disclosure or
confirmation; rows of a non-Personal Space are recorded per Run and source
Space in the egress ledger with pointer-only member notices under that Space's
live notification setting (ADR 0013, amended 2026-12-06). Rows release
only with the canonical pointers their read declares; a Session's retained
model context is retired before a turn in which a source it holds would no
longer pass, checked at queueing and again at launch, and never resumed when
its rows have no recorded source; replies written from such rows are not
replayed as history. Aggregates over withheld rows are dropped and oversized results
withheld whole. Released rows
are logged as same-owner Agent reads and end WeChat continuation of the
Session. The action grants no standing
authority, no other identity and no route or query beyond the catalog.
A change of eligible backend can replace the settled Host thread
and move its managed execution context while the control-plane Session remains
the authority for the person's chat history. It cannot transfer a vendor
session or workspace between Hosts. Room dispatch keeps its own execution
and access authority.

**B39** — No vendor CLI or external runtime is the source of truth for memory, policy, permissions, or audit records. These always live in the Rainver database regardless of which runtime adapter is active.

**B40** — An enterprise or commercial deployment must be able to disable any runtime adapter (for example `claude_code`) without breaking the rest of the system. Adapter availability is checked at run time via runtime-generic status/detection; unavailability must be surfaced as a clear error, not a silent fallback to unsandboxed execution.

---

## CLI Credential Boundaries

**B45** — A vendor CLI's login belongs to the copy that holds it, on the
execution host that runs it (ADR 0016 §7). Rainver stores no CLI credential,
resolves no path to one, and mounts none into anything. A Run dispatched to a
host names the host and the installation; whatever that copy is logged into is
what it uses.

**B46** — A CLI runtime profile that names no execution host is not a runnable
backend. There is no server-side copy of a vendor CLI to fall back to, so such
a profile is filtered out of conversation backends and marked
`credential_available: false` in routing rather than dispatched to a machine
that would use its ambient login.

**B47** — What the control plane learns about a CLI's login is exactly: whether
it exists, the account ids and kinds a multi-account CLI reports, opaque vendor
account/organization/product identifiers tied to the measured login, and
subscription percentages with reset times, plus the measured login’s full email
and optional organization/workspace display name under the existing quota read gate.
Display metadata never defines pool identity or widens visibility. Native Antigravity status-line
email may be hashed on the Host as an explicitly email-based identity; it is
not an immutable Google account ID. Never the credential, its contents,
or its path (B64). The host queries the vendor or its own native CLI;
account matching never widens another Host's or user's read/spend authority.

**B48** — A managed adapter's login, native history and user configuration live
in its stable host-local HOME, outside versioned program directories. Upgrade,
reinstall, rollback, pruning and binary removal preserve that state; rollback
changes binaries, not user data. The machine's `own` CLI and other adapters or
hosts remain separate, as is each added account of a copy, which has a login
home of its own (`own~<id>`, `managed:<version>~<id>`). A Run uses the account its
Profile names or stops; no other login replaces it, and nothing switches the
machine's own login. Credentials never travel through the server; this is
local continuity of one managed installation.

**B49** — No API of Rainver's returns a runtime credential's value, and none
returns a path to one. A managed subscription reports connection state and
quota; a host's copy reports whether it is logged in, which accounts it holds,
and what its subscription has left. Nothing else about either crosses an API.

## API Entrypoint Boundaries

**B50** — `server/` is the TypeScript backend source root. The Compose/API
entrypoint service name remains `server` for web, dev, test, and prod.
The gateway module owns routing and request context. Do not add a second
entry layer. Unknown `/api/v1/*` routes fail closed with the local 404 catch-all. Schema authoring
goes through Drizzle definitions under `server/src/db/schema/`; generated SQL
artifacts live under `server/migrations/` and are applied only through the
explicit server migration runner. Do not hand-edit migration SQL for schema
changes. The server service process does not auto-migrate on startup.
DB-persisted API-key storage is disabled. There is no `api_keys` table.

**B66** — A new Agent entry point (HTTP route, tool surface, or any future
host) is a thin adapter over `SystemActionDispatcher`
(`server/src/modules/systemActions/systemActionDispatcher.ts`). It may
translate transport-specific request/response shapes and assemble which
actions to expose, but it must not itself decide grants, evaluate policy,
mutate a domain table, or otherwise define action semantics — that belongs to
the single `SystemActionGateway`/`SystemActionDispatcher` path
(The Run-scoped `CliAgentToolTransport` calls it directly).
Runtime delegation materialization
(`AgentGroupRuntimeDelegationMaterializer`) is a documented exception, not a
model to copy: it runs after the Run has already terminated and so cannot go
through a run-scoped dispatch, but it still independently enforces the same
grant rather than skipping the check. See
`.agent/architecture/SYSTEM_ACTIONS.md`. A coding agent adding a new surface
must reuse the Gateway/Dispatcher path rather than building a second tool
system, and any surface that genuinely cannot call `SystemActionDispatcher`
must still enforce the same grant and policy checks itself, not skip them.
For Path B specifically, an ungranted delegation must leave a completed
denial audit event; an admitted delegation must leave the normal invocation /
completion pair.

---

## Deployment Boundaries

**B41** — The main app container does not directly restart or rebuild itself, and the server never holds Docker authority. A product deployment trigger is a job record the server stores and the privileged deployer *pulls* over the internal-token channel; the server never pushes into the deployer and never executes deployment steps itself ([ADR 0020](decisions/0020-instance-update-through-deployer-pull.md)). Both halves exist: `deployment_jobs` with its append-only stage events, admin routes under `/api/v1/deployments/`, and internal routes under `/internal/deployment/` that only the internal token reaches; the deployer's pull loop claims a queued job on its heartbeat and reports each stage back. An update is refused outside production, where images are built from a checkout the sidecar does not mount. Explicit operator execution of the allowlisted scripts remains a separate, unchanged trigger.

**B42** — The deployer Unix socket is never exposed on TCP and remains private to the privileged deployer container. It must not be placed in `RAINVER_HOME`, mounted into the server container, or made reachable from an agent runtime or sandbox. Filesystem permissions are defense in depth, not an approval mechanism.

**B43** — The deployer's Unix socket accepts exactly `rebuild_rainver`, `restart_rainver`, and `health_check`; its pull loop accepts exactly `update` and `check_update`. None of these jobs accepts request arguments. The deployer never accepts arbitrary commands, request-to-environment overrides, self-evolution jobs, code-patch jobs, capability jobs, caller-selected script paths, image tags, or channel changes. A deployment job may be created only by the instance administrator through an authenticated admin route; that request is the per-instance human approval ADR 0017 §1 requires for deployment, and the job row with its stage events is the durable audit. No Proposal applier, Agent, automation, job, or scheduler path may create one. The deployer never writes the instance `.env`; channel selection and rollback are host operations.

**B44** — The deployer container's Docker socket is host-equivalent authority. Its `ops/` mount is read-only — the compose files and ops scripts the deployment steps read, from either a checkout or a versioned production bundle, and no writable checkout. The instance mode root is mounted at its host path so that client-side Compose reads and daemon-side volume sources name the same directory, and the container never edits the instance `.env`. Nothing on the evolution, `code_patch`, capability, agent-runtime, automation, job, or scheduler path may reach deployer input or invoke its scripts. The update job recreates `server`, `frontend`, and `sandbox-runner` only; the deployer never recreates itself. CLI execution is a separate run path entirely: the `rainver-host` daemon inside `sandbox-runner`, isolating each Run in its own bubblewrap namespace, reached over the host WebSocket. It is never routed through the deployer protocol and never given deployer input.

**B44A** — An Rainver instance must never be directly exposed to the public internet. The current frontend has no production TLS termination, rate limiting, or general CSRF-token hardening. Any move toward internet exposure must first implement and review those controls and update the security boundary documentation.

---

## Change Convention Boundaries

**B58** — Do not introduce compatibility aliases or dual authorities. When a
concept is renamed or replaced, the old name is removed in the same change. Two
names for one thing, or two documents claiming the same authority. Do not
leave that as a migration convenience.

This holds across data-model cutovers too: data in an older shape is converted
once by maintenance migrations or refused, not decoded at runtime
([ADR 0027](decisions/0027-problem-engine-research-separation.md) decision 6).
Old page URLs may redirect as navigation only.

**B59** — `server/migrations/` is an append-only chain. `0000_baseline.sql`
is frozen, and every schema change after it is a new numbered file appended by
`pnpm run schema:generate -- --name <name>` from the Drizzle schema, with data
backfills written into that same file. A migration that any database has
applied is never edited, renamed, or removed — the runner records checksums
and refuses a changed one, and `baselineSchema.test.ts` pins the baseline's
hash. The explicit exception is an unpublished plan's terminal development
suffix: [ADR 0025](decisions/0025-unpublished-migration-squash.md) permits the
dedicated squash tool to produce one formal migration and convert existing
databases without a reset. Published migrations and the baseline remain
immutable. Never manually rewrite applied records or bypass checksum checks.
Do not fold a change into an earlier file, and do not add compatibility
shims in application code for a shape a migration has already replaced. A
release's migrations run while the build they replace is still serving (ADR 0020 §5 puts
`migrate` before `recreate`), so each one must leave the schema readable by the
previous build — expand in the release that needs the new shape, contract in a
later one. That is a constraint on what a single release may drop or rename, not
a licence for compatibility code: B58 still applies to the application.

The chain has four explicitly authorized schema-epoch replacements: the ACP
runtime-authority epoch
([ADR 0022](decisions/0022-acp-runtime-authority-and-schema-epoch.md) §5), the
authentication-foundation epoch, the host-thread-tool-field epoch, and the
access, reading and execution integrity epoch
([ADR 0025](decisions/0025-unpublished-migration-squash.md#historical-schema-epochs)).
A database from before the current
epoch has no upgrade path or compatible backup restore: it must be recreated
from the baseline. None of these decisions itself authorizes deleting a
running database.

`server/migrations/README.md` states the current epoch beside the chain, and
`baselineSchema.test.ts` pins its hash and contiguous chain shape. Everything
after the current baseline is append-only again on the terms above. A schema
epoch is not a repeatable maintenance technique: any future fold needs its own
accepted decision and explicit data-loss acknowledgement; nothing in this
paragraph licenses folding an ordinary change back into the baseline.

The exception is an **offline maintenance migration**, and it is marked as one:
`-- rainver:maintenance` on a line of its own within the first 20 lines of the SQL file. Such a
migration removes something the running release still reads, so `start.sh` and
the deployer's UI update both refuse it and name
`./ops/scripts/start.sh --maintenance`, which stops the applications, takes the
dump, and applies it with nothing reading the old shape (ADR 0016 §10).
The distinction is compatibility with the running version, not whether a
database changes: an ordinary migration that adds a table stays installable
from the UI. Reach for the marker only when expand-then-contract cannot be
split across releases; a maintenance upgrade is downtime someone has to
schedule.

**B60** — Internal UUIDs remain valid storage and transport identifiers. Users
never type them in normal product flows, but that is a UI requirement, not a
reason to invent a second identifier scheme.

**B61** — Implementation functions and tests use domain names, never `phase1`,
`phase2`, `phaseX`, or similar migration-stage names. A plan's phase numbering
is scheduling vocabulary and must not outlive the plan by being written into
code.

---

## Open-Source Boundary

**B70** — (ADR 0017) A write is gated behind per-instance human approval only when it is self-modification, a long-term belief that widens reach, a real-checkout change, an exposure change, money above a bounded default, a credential or deployment change, or the Project's direction — and the action's registration names which. Every other Project-internal write is governed by trigger origin — the Run's verified root origin through delegation, graph and continuation hops (`effectiveRunTrigger`; a continuation inherits only within its cause's budget, an unverifiable chain is never `manual`) — (`manual` executes; anything unattended is `require_approval`), with one exception — an Agent writing its own persona on an `agent`-scope entry, a first one as much as a revision, which is governed instead by ADR 0003 §5 and named in B10 — and by bounds set before the work runs (Project-write fan-out ≤ 5 per turn, follow-up Tasks applied for the turn included, with the narrower conversational pacing of ADR 0019; spend at the pipeline's bounded default, the remainder offered once), with review-after: every such write is in Updates with undo, and attention carries only what a person must decide. A default may flip from proposal to direct only after the review it displaces exists.

Work a person's own Room turn authorized — temporary delegation or an
explicitly requested task collaboration (one open Task and fixed participants,
declared by the original manual Room turn or its coordinator completion) — has
no cumulative handoff or container-turn limit and needs no further
confirmation: it is counted, the Room receives one de-duplicated non-blocking
reminder per crossed server threshold (25, 50, 100, 200, then doubling), and a
continuation inside it keeps its manual cause regardless of count. There is no
mode, cap or reminder request to declare or enable; an Agent declaration
carrying one is refused, and no Agent, tool or conversational confirmation can
change an active collaboration. After its Task is done/cancelled, the
coordinator may declare a new open Task in the same container, including on a
completion turn. Holds and review waits, pause (resumable) and stop or
coordinator cancellation (terminal for that declaration), lost authority,
three children in a row without a result, depth one, per-turn fan-out, the
workspace lease/FIFO, participant authorization, content access, spend and
subscription gates still stop or bound it. A container not rooted in a
person's own turn (continuation, automation, schedule) and every discussion
keep their own cumulative, round and spend bounds; none is upgraded to
`manual`. Unreadable collaboration JSON — including an earlier mode/cap record
the earlier release itself refused, which migration 0024 leaves unconverted —
fails closed with `collaboration_budget_invalid`; it is never read as a budget.
A completion is judged on the same facts as admission (three children in a
row without a result end its manual cause and fan-out). Room collaboration
notices are read by every Room member and never carry Task content.
Every Room container shares a bound of 10 × max(1, delegatable roster Agents),
excluding the coordinator, and twice that as its hard bound; depth is one. For
temporary delegation a person's own turn authorized outside a discussion, the
hard bound limits only one turn's fan-out (its children outstanding at once):
there is no soft or hard total, and its notices are the threshold reminders
above. For a container not rooted in a person's own turn and for every
discussion (explicit or emergent, even under a person's turn) soft and hard
are cumulative delegation bounds and each delegation budgets two Agent turns;
crossing soft admits and records one visible Room notice, crossing hard is
policy-denied and audited. Admission and the usage notice share this one
classification. An explicit budget passed internally by the server overrides
the default; Rooms expose no user-facing budget parameter. Each subgroup's hard
bound can narrow, never widen, the container bound. This does not raise the
five-object Project-write ceiling (ADR 0017).

**B22** — The project is open source. Do not put private data, real user memory, or non-shareable credentials into the source repository; see B1/B2.
