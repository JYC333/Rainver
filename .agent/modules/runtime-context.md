# Module: Runtime Context

Runtime Context is the single authority that turns a physical model invocation
into an authorized, budgeted, immutable Delivery. Managed adapters, direct Chat,
Room turns, and local CLI adapters all enter through
`RuntimeContextInvocationGateway`; they do not assemble context themselves.

## Ownership

`server/src/modules/runtimeContext/` owns:

- typed acquisition from the Run, execution-control snapshot, Work Context,
  canonical messages, checkpoints, and Retrieval authority;
- deterministic normalization, precedence, deduplication, budget planning, and
  managed/CLI rendering;
- immutable Invocation Delivery and safe Invocation Snapshot lifecycle;
- scope-sequenced Context Events, capture gaps, Micro Checkpoints and
  corrections — an audit ledger, read by Context Ops and the history tools.

Canonical bodies remain in their owning domains. Runtime Context persists refs,
delivery evidence, safe projections, and continuity state; it is not a second
Memory, Message, Project, Policy, or Retrieval store. Retrieval authorization
stamps each item's `owner_user_id` and visibility from the canonical source so
`context_taint_json` can require contributing-owner egress review.

## Invocation contract

For each physical provider or CLI call orchestration supplies an invocation id,
the instructing user and Space, a `TurnContextRequest`, the immutable
execution-control snapshot id, adapter/provider/model identity, and a unique
Usage source id. `prepareInvocation()` reacquires and reauthorizes live inputs,
plans a `RuntimeContextEnvelope`, authorizes it against the control snapshot,
and persists one accepted `InvocationDelivery` plus its safe snapshot draft.
Delivery includes an optional numeric `context_estimate` projection of the
accepted allocation buckets for usage diagnostics; it is not another planner.
CLI aggregate usage cannot measure the input size of a single Delivery, so its
Snapshot `actual_tokens` and window reconciliation remain unmeasured instead
of recording only uncached input as the actual size. Cumulative measured
buckets and the runtime's last occupancy report remain in the usage record.

The adapter may only render the accepted Delivery. It cannot fetch additional
context, reorder items, change precedence, rebudget, or reuse a Delivery for a
different physical call. It acknowledges delivery and finalizes the invocation;
tool loops prepare a new Delivery for every physical provider request.

An explicit native ACP model selection is read from the Run's session config
before planning and recorded on the Delivery. ACP config options do not report
model context limits, so every runtime-native ACP session uses a null window
(`acp-runtime-managed.v1`) instead of a guessed 16K limit or per-model Rainver
exceptions. Required and pinned content remains intact; optional ranked content
has a separate 16,384-byte-estimate budget. A ranked item that does not fit is
cut to the remaining budget: conversation continuity keeps its end (the turns
just before the current message), anything else its beginning, and at equal
rank continuity is placed before a retrieved hit. The CLI enforces its actual model
limit and any rejection is surfaced as a runtime error. A Profile bound to a
Rainver ModelProvider uses the shared model catalog and its numeric window
plan, including the conservative unknown-model fallback.

The Delivery renderer keeps delegated instructions and reference data before
user input, and places the current message last even when a Room recipient
instruction is another `user_input` item. The ACP adapter preserves that
Gateway-owned order.

For a server-marked private Assistant excerpt, only the request is current
user input and eligible as an instruction quote. The reviewed history is
a separate required `room_quoted_history` reference with external untrusted
status. The Gateway revalidates both against the same authorized Room
message. An unreadable legacy excerpt cannot become a new instruction.

For an ordinary `chat_turn.v1` Run, the current input is the canonical user
message. Delivery includes the message text and descriptors for its claimed
images, file snapshots, immutable input resources and explicitly selected
Skills. A message that contains only an image or file still has current input
from its persisted attachment. Planning and transaction-time authorization
use the same message renderer. Authorization reloads the message-owned
descriptors in the source Space and compares the complete rendered input.
A direct-chat message authorizes the Run it started and each retry of that
turn: the retry route reuses the message and records the new Run in its
`retry_run_ids`, which `loadAuthorizedCurrentContextMessage` and the
Gateway's message check both accept. A Room retry reuses its message the same
way. Conversation continuity excludes
the same current message. At ACP dispatch, conversation-input hydration adds
native image blocks and resource links. Input resource descriptors already in
Delivery are sent once. The adapter sends Delivery instead of the raw
Run prompt. A session handoff uses its own Run request as current input and
does not hydrate the pending user's message attachments. A delegated child
Run (`runs.delegation_id` set) also uses its own Run request — its delegation
instruction — as current input even though it inherits its parent's
`chat_turn` record: the person's message is the parent's input, and a child
handed it would act as a second coordinator on that message
(`currentRuntimeContextInputRef`). ACP hydration applies the same boundary, so
inherited chat-turn metadata does not attach the parent's images or resource
links to a delegated child's request.

When the current input is a Run request, an identical task instruction is not
also acquired as `run_instruction`. A Room delegation's prompt is assembled
from standing context and a handoff followed by that same instruction, and the
assembling code records `run_request_includes_instruction: true` on the child's
`model_override_json` (`agentGroups/service.ts`, read by
`runtimeContext/runRequest.ts`). Acquisition, delivery revalidation and
canonical Run-request history read that recorded fact; they never infer
assembly from matching text, so a prompt that merely ends with its instruction
keeps both. Distinct instructions remain authoritative and intact.

An explicit delegated continuation keeps the full prompt in canonical
history. At claim, after workspace admission, the server verifies the
reserved workspace and generation, dispatch lock, vendor session and
identity digest. Only a matching placement can mark the existing prefix as
held. Acquisition and delivery revalidation use the same `runRequestText`
function to omit exactly `host_thread.identity_prefix_chars` and its separator
after verifying the prefix digest. The writer fallback can also be omitted
when its exact SHA-256 digest matches `delegated_write.fallback_digest`
and the remaining text is exactly the unchanged instruction. A new suffix
keeps the fallback. Fresh placement or a fork keeps the full request.

## Continuity

Conversation and task continuity is an ordered ledger of canonical refs, not a
route-owned prompt cache. Runtime events are append-only per typed work scope.
Terminal events create deterministic Micro Checkpoints. Nothing extracts from
the ledger: there is no semantic-checkpoint job and no provider call behind a
turn (`context_semantic_checkpoints` keeps only rows written before that job
was retired, and the correction route still supersedes one of those). The
ledger is the audited record; it is never replayed into a vendor CLI session,
and the conversation's own summary is the one an Agent writes on request
(`modules/hosts.md`, "Conversation summary and restart"; ADR 0014 §11).

A direct conversation's raw tail follows the canonical visible message path
through the triggering message, including messages whose ledger capture is
still missing. Clock timestamps and delayed event arrival cannot reorder that
tail or admit later messages. A checkpoint excludes only the messages its
ledger prefix actually captured; the prefix ends before any known message
outside the trigger's path. The current message stays available to acquisition
and is excluded from historical rendering.

A Room recipient's Work Context scope is one Conversation with that
recipient: a `room_conversation_recipients` row, created on the first Run that
resolves it (`policy/executionControlSnapshots.ts`) or explicitly configures
its scope, and authorized through the
recipient's Room membership in `workContextService.ts`. Its ledger, checkpoints
and Setup belong to that Conversation alone; another
Conversation's transcript never enters its history (ADR 0014 §11).

Room Runs from before per-Conversation scopes have control snapshots naming
the whole-Room recipient scope. The upgrade split (in `0002_skill_library_and_upgrade_repairs`)
moved their events and capture gaps to the Conversation scopes but
left the snapshots alone, because they are audit records. Continuity therefore
counts a Run as in scope when its snapshot names the scope, or when the scope
is the `room_conversation_recipients` row for that Run's own Conversation and
the snapshot names that row's recipient (`controlInScope` in
`continuity/service.ts`); the canonical-ref checks use this rule. A Run
of another Conversation with the same recipient is still foreign.

A capture gap is recorded with the event it buffered (`context_capture_gaps`,
`replay_event_json`) and the scope stays `partial`. No job replays or
reconciles it afterwards: the ledger is an audit of what was captured, and a
known gap is shown as one rather than repaired later.

## What an ACP Run is sent

The vendor CLI session is the conversation's working memory. The host thread
records which ACP session a Conversation × Agent continues
(`host_threads.vendor_session_id`, `modules/hosts.md`); a Run resumes that
session and its Delivery carries the turn's current input, attachment
descriptors and whatever is this turn's own (a routed segment, a retry note,
a Skill the person selected in the message). The **standing items** — the
Agent's instruction (`agent_version`), the Project Instruction and Brief,
the Skills bound to the Agent or Project, the Room identity block — are sent
into a fresh session and into a resumed one only when their versions changed:
`PgDirectProvider.standingAlreadyHeld` hashes their source refs
(`standingItemsDigest`), using the Agent id and rendered-content hash for the
Room identity instead of its per-Run audit ref. It compares with
`host_threads.standing_digest` for the very session being resumed and records its decision on the Run
(`model_override_json.host_thread.standing_digest` / `standing_sent`); the
thread learns the digest only from a Run that carried them and landed
(`recordRunOutcome`), exactly as the Room identity digest does, so a retry
after a failed turn sends them again into the session that turn opened. A
direct chat's thread has no `space_id` (`ck_host_threads_owner`); this lookup
and Run routing scope it through its Agent's Space instead. No
history, checkpoint or event delta is delivered into a resumed session (the
continuity acquisition returns nothing for a vendor CLI Run,
`productionAcquisition.ts`): the
session already holds the conversation, and every ACP client surveyed (Zed,
JetBrains, Vibe Kanban, Paperclip, Symphony) works the same way. A fresh
session — the first turn, a context reset, a restart from a summary — opens
with standing context and the conversation title, plus the summary the Agent
wrote when it is a restart (`modules/hosts.md`, "Conversation summary and
restart"); nothing of the transcript is replayed, as with a cleared CLI
session. The one exception is a briefing highlight the person attached for
this turn, i.e. after the Agent's last reply. A fresh session gets it as a
required `room_briefing_reference` item: reference data, `external_untrusted`,
the stored copy verbatim. A resumed session reads it in the Room increment.
Either way the planner and the gateway first re-verify it through the Source
egress gate against the Delivery's own destination, which comes from the Run's
persisted adapter and ModelProvider (`runDestination.ts`), never the editable
Profile. The gateway does this after locking the copy's Source closure, held to
commit, and refuses the Delivery otherwise
(`informationDigest/briefing/referenceDelivery.ts`).
`lockBriefingGenerationAuthority` exposes the existing whole-version fence
(briefing row, complete audience, context/signals/grants/subscriptions, canonical
Source item/connection locks) for both physical generation Delivery and R2 theme
publication. Exact original Snapshot/Artifact and strategy-version rows are also
locked. The caller re-authorizes the actual frozen Run destination after locking;
this is not a new grant or a Profile-derived fallback. Publication holds the same
fence to commit, so a canonical Source revocation either commits first and is
refused, or waits for that publication. Original network/model execution still
happens outside the transaction.
Provider-backed continuity is gated the same way for any briefing reference
it replays. The remote Host adapter sends the Work Skill pointer into a fresh
session only; a resumed session already holds it. A resumed turn that
carries only the person's message is sent as that message, verbatim
(`runs/acpRuntimeContextPrompt.ts`). After the Delivery the order is fixed:
Run control, then the person's attachments, then accepted Skill links. Run
control is not a Delivery item: the remote Host adapter composes it from
server-held Run state after the Gateway accepted the Delivery, each entry
tagged with its source (`execution_workspace`, `work_surface`,
`ordinary_tools`), under its own `## Rainver Run control` heading that says it
is not the person's text and grants nothing. Attachments get their own
`## Current user attachments` heading. Every Rainver heading carries a marker
drawn fresh per prompt (`[rainver:<hex>]`), so a message or attached file
cannot imitate a Rainver section; a verbatim message stays the first block.

A Run that parks mid-turn (`waiting_for_dependency` or `waiting_for_review`)
writes the session the runtime reported back to its
`host_thread.runtime_session_id`, so its next attempt resumes that session
instead of the one it was created with. Tool grants, instructions and egress
are enforced per Run by the dispatcher and re-sent through standing context
when they change; none of them rotates the vendor session. The session is
replaced only by the person (a reset, or a restart from a summary), a runtime that refuses
to resume it (`runtime_session_invalid`), or a changed host or working
directory.

The Project's work documents (`project_work_docs`, a direct, ranked, `derived`
reference item) are no standing item: they are built for each Run by
`projectWorkDocs/handoffContext.ts`, from its task and its readers. A resumed session gets
only what changed since its last accepted Delivery, read from
`delivery_metadata_json.project_work_docs`. Delivery and preview both ask
`authorizeWorkDocsHandoff`; `assertResumedWorkDocsAuthorized` asks about what a resumed
session was given. See [Project work docs](project-work-docs.md).

### Joined acceptance

`server/test/promptProvenanceAcceptanceDb.test.ts` drives each conversation
path through production on real PostgreSQL — the direct chat and retry routes,
`RoomService` send/retry/summary, and a manager's mid-turn `agent.delegate` —
with the `agent_run` job handler executing every Run. A synthetic daemon on the
Host connection registry (`test/support/syntheticAcpHost.ts`) records the ACP
prompt it is actually sent. For one invocation, `test/support/promptProvenance.ts`
checks that the Invocation Snapshot names the persisted Delivery and exactly
one canonical current input (`currentRuntimeContextInputRef`), that the
prompt's text sections reproduce every Delivery block hash once and in order
with the current input last and present exactly once, and returns the
attachments and continuity facts each path asserts: fresh and resumed direct
and Room turns, an image and a draft `input_resource` (descriptor once, link at
the edge, no body), direct and Room retries, a delegated child and a summary
handoff (own Run request; no parent message, descriptor or image). Component
contracts remain in `acpRuntimeContextPrompt.test.ts`,
`remoteHostCliAdapter.test.ts`, `conversationInputService.test.ts` and
`runtimeContextDeliveryDb.test.ts`.

### Run context traceability (`run_context_trace.v1`)

For a visible Run, inspect `context_trace` on `GET /api/v1/runs/{id}/trace`.
Start with `last_confirmed_stage`, then compare `attempts[].planned` with
`attempts[].actual`. Check the Note offsets and reasons alongside the ACP
section list. A prepared section alone does not establish transmission.
An absent entry can reflect a visibility filter or size cap.

The server keeps diagnostics per attempt in
`invocation_deliveries.delivery_metadata_json.context_trace` without a migration.
Historical deliveries lacking diagnostics have `recorded: false` and
`last_confirmed_stage: "legacy_unrecorded"`. The response includes at most
the newest 20 attempts and associated snapshots. Check `attempts_truncated`
before interpreting the history.

The fields cover three stages of investigation.

  - `planned` records Project standing context (`sent` vs
    `held_in_resumed_session`), Brief/Instruction status (non-oracle
    `unavailable_or_withheld`), continuity skip reason (e.g.,
    `vendor_cli_session_managed`), automatic retrieval execution/skip reason
    and post-ACL candidate/omission reasons (`excluded_or_outside_ref_scope`,
    `egress_or_version_ineligible`, `truncated_by_max_results`), explicit ref
    counts, and `ContextWindowPlanner` before/after token & char lengths plus
    `trim_side` (`head`/`tail`) for every planned/trimmed/blocked item.
  - `actual` records attempt-bind `agents/noteRecall.ts` skip reasons, strictly
    authorized candidate selection/omission reasons, and exact passage/block
    truncation ranges (`original_text_chars`, `extracted_text_chars`,
    `text_offset`, `text_end`, `text_limit`, `serialized_chars`,
    `serialized_char_limit`, and the exact delivered `excerpts` ranges; for
    several excerpts `text_offset`/`text_end` bound them and
    `extracted_text_chars` is their total length; records written before
    excerpts have no `excerpts` field), together with ACP prompt dispatch facts (section
    kinds, char lengths, sha256 hashes, attachment/skill counts,
    `frame_sent_to_host`, `acp_prompt_sent`, `acp_turn_completed`,
    `acp_last_phase`, and `last_confirmed_stage`).
  - `unobservable` explicitly declares that vendor-internal prompt compaction
    and model attention/consumption are not observable; Rainver never claims
    the model read or used delivered context.

The new diagnostic fields exclude raw prompts, Note bodies, titles, and search
terms. `readAuthorizedRunTraceBundle` in `runtimeContext/contextTrace.ts`
projects diagnostics, snapshots, events and steps together. Summary viewers
receive `withheld: true`, no attempts and no snapshots. Full Run access still
requires current object and source permissions. If the selected Note becomes
unreadable, the projection hides its recall event and ACP section, renumbers
visible candidates and excludes unevaluated candidates whose presence would
reveal the selection. Retrieval also excludes limit-only omissions when the
selection cannot be shown. Counts reflect the viewer’s filtered projection. Stored
audit records remain unchanged.

See `server/test/runContextTraceDb.test.ts` and
`packages/protocol/test/runtimeContext.test.ts` for regression coverage.

A Project Brief restates what its `source_refs` cite, so it is a standing item
only while its whole Source lineage reaches this Run's recipient
(`retrieval/lineageRelease.ts`, `lineageRelease`): every connection it carries
live, readable by the person and this Run's Agent (`allowed_agent_ids`) and
consenting to the Run's actual model destination under the Space's egress
setting, and every Note on the way passing its own gate; an unverifiable
citation withholds it. Acquisition leaves a Brief that may not out of the plan
(`releasedBriefIds`, the direct Brief and a pinned or one-off Brief version
alike), and the Delivery gate rechecks the same rule for the final envelope
(`authorizeExplicitSource`), holding the connections `FOR SHARE`, so a
withdrawal between planning and delivery refuses the attempt. Every Brief item
(the direct Brief, a pinned or a one-off reference) carries one canonical text,
its version's semantic projection serialized (`projectBriefContextText`), never
its ids, status, project status, reviewers or timestamps; the renderer sends it
unchanged, and the envelope's Brief text must equal the version's canonical
text byte for byte (`briefTextMatchesVersion`), or the attempt is refused with
409. The Delivery's
destination is classified as the Run's own (`classifyRunDestination`): a vendor
CLI or ModelProvider by its binding, and a bound `runtime_key` this server does
not know as external, so it passes the external-egress gate and each Source's
external consent. A Brief version
pinned to a Run or Project and since withheld (unreadable to the person or its
lineage no longer released) is omitted at acquisition — the rest of the
context still assembles — while a new explicit pin of it is still refused 404
(`resolveExplicitReferences`, `withheldBrief: "omit"` only on the acquisition
paths). A resumed native session that already holds a Brief version is checked
the same way: `assertResumedResourcesAuthorized` re-runs `lineageRelease` for
each held Brief against the current Agent and destination, and a withheld one
raises the resume refusal below, so the session is retired and the next turn
starts fresh without replaying it. The Room's
internal Project guidance is built once per message for every recipient and is
not gated per Agent or destination, so it states only whether a goal is
defined, never the goal itself.
### Automatic Note benchmark

Run `server/test/contextBenchmarkDb.test.ts` from the server package using
[COMMANDS](../COMMANDS.md#server). Each case uses an isolated Room and real
PostgreSQL. The in-process ACP host captures the production prompt and replies
with fixed text. The test compares the delivered Note section hash and passage
range with the authorized trace. It measures automatic Note recall in a fresh
session, separate from the knowledge retrieval switch, tool searches and model
answer quality.

The `Context benchmark` JSON line reports candidate hits, correct first selections
and complete evidence sets over positive cases. For each target, `missing` lists
one-based indices into its synthetic evidence phrases. Each phrase must occur
verbatim inside one received excerpt, and each excerpt must equal the target
text at its stated offsets; a phrase spanning two excerpts does not count. The
trace's `excerpts` must equal the delivered ranges. A truncated passage may
still cover all the evidence. Negative controls require no candidate or Note section and do not
inflate recall. Access checks inspect both the full prompt and trace response.
`estimatedTokens` covers the related Note section including its header and metadata.
`ms` spans message submission through synthetic run completion, excluding setup
and the trace read. Neither is a billing figure, and `ms` is not a gate.

`estimatedTokens` is a regression gate on totals only, because the UUIDs in each
section move a single case by a token or two. The test
`Context benchmark usage stays within its ceilings` prints a `Context benchmark usage`
line comparing each case and the totals with the same measure recorded at
54579f4a6 (Node 24.22.2), before excerpts grew only by dependent text: the
original ten cases went from 4,319 to about 1,311 and all thirteen from 5,637
to about 1,719. It requires at most 3,100 for the original ten and 4,000 for
all cases; it is skipped when only some cases run.

Compare the same corpus and Node version before and after selection changes.
The default suite enforces per-case floors and checks isolation and revision
freshness. Set `CONTEXT_BENCHMARK_STRICT=true` to require every evidence phrase.
Add synthetic examples in `server/test/support/contextBenchmarkCases.ts` and
raise floors when improvements are confirmed. Keep expected answers out of
questions and use separate paraphrases to check for overfitting.

## Knowledge retrieval switch

Whether a conversation searches the knowledge base on its own is the person's
choice. A direct chat or Room recipient retrieves only when its Work Context
Setup's `retrieval_preferences.enabled` is true, so a new conversation starts
with retrieval off. Root tasks and workflows keep retrieving unless their setup
turns it off. `GET`/`PUT /api/v1/runtime-context/work-contexts/:scopeId/retrieval`
read and set the switch and its `preferred_domains` as the next Setup version
for that person and scope; a direct chat's scope is its session. A Room
Conversation has one shared switch at
`/api/v1/runtime-context/room-conversations/:sessionId/retrieval`, independent
of which Agents are addressed. The session repository stores this preference
in `sessions.metadata_json.knowledge_retrieval`, preserving other metadata;
reads and writes require an active Room member with Project read access.
Reading creates no recipient scopes. Each invocation copies the current
Conversation choice into that recipient's versioned Work Context Setup before
its execution snapshot is frozen. New recipients inherit the same choice;
existing Runs keep their original version. With no explicit Conversation choice,
retrieval is off. Both composers show one short switch without Agent names.
Governing policy can still forbid retrieval.
Both `PUT` URLs, `POST /api/v1/runtime-context/work-contexts` (Setup versions),
`POST .../work-contexts/:scopeId/checkpoint-corrections` and
`PUT /api/v1/runtime-context/policies/:scopeType/:scopeId` are formal adapters
over keyed, strict, human-only core commands (`runtime_context.*`, see
`runtimeContext/operations.ts` and `policy/runtimeContextOperations.ts`). The
owners keep their advisory locks, stale-base checks, governing-policy limits and
own `work_context_setup.change` / `runtime_context_policy.change` decision
records inside the operation transaction; receipts carry ids and versions only
and clients reread the switch, Setup or policy through the GET readers. A
replay is released only while the person can still read that Work Context or
Room Conversation, or still change that policy scope. The Room switch takes
the Room and member rows `FOR SHARE` before writing the session, the order the
Room writers use. Known stale-base, scope and policy-limit refusals are an
explicit message allowlist; any other domain error stays internal.
`POST /api/v1/runtime-context/policies/resolve` is the read-only core query
`runtime_context.policy.resolve`. `POST /api/v1/runtime-context/preview` is the
keyed command `runtime_context.preview.request`: it checks the Work Context is
readable under its lock and commits a single-attempt `runtime_context_preview`
Job (`runtimeContext/previewRequests.ts`), because planning can embed the
retrieval intent and records context-injection reads. The Job rechecks the Work
Context, and its start fence means an unknown outcome is never re-run.
`GET /api/v1/runtime-context/preview-requests/:jobId` releases the envelope only
to the requester and only while every part of it is still current, decided in
one transaction by `releaseRuntimeContextPreview`: the Work Context lock and its
locked active Setup (the planned version), then the Delivery gate itself
(`PgInvocationDeliveryAuthorizer.authorizePreviewRelease`) over **every** item,
blocked ones included — Run, Agent, Project, Folder and egress authority; the
current Message and continuity; Room recipient/routing/briefing items;
Evidence Matrix Artifact body as the ordinary Artifact detail reader releases
it (`artifactBodyReleased`: row ACL, Run Room, Source-derived gate, its
research call and, recursively, every `input_refs` Artifact, Note, Thread and
Task with their Source policy, including a Project-less input Artifact's
owning Task through `task_artifacts`), under `lockArtifactReleaseClosure`, and
only at the version the Run's queue froze — the body's digest and the Source
connections it names (`evidence_matrix_sha256`,
`evidence_matrix_source_connection_ids`, `frozenEvidenceMatrix`; the matrix is
rewritten in place by every later queue), each of those connections still
released to the person, the Run's Agent and this Delivery's destination
(`releasedConnectionIds`). Planning (`loadProjectResearchMatrix`) refuses a
matrix that is no longer that version and a contract that froze none, so a Run
queued at A is never planned with B. Only Agent Runs plan through this path;
the queued research stage Runs are ProviderTask Runs whose request is the
rendered instruction alone (`researchStageTasks.ts`), which carries no matrix
body; Skill
package binding and package
(compared key-order independently, since the stored plan comes back from
jsonb); Project Brief/Instruction versions; the Run's own AgentVersion
instruction; retrieval source, Source policy and egress (a trimmed ranked item
is compared with the canonical trim) — and finally the retrieval release
closure. Each owner check takes its `FOR SHARE` locks in that transaction, so
a concurrent revocation either commits first and is seen or waits for the
release decision. The gate takes the Work Context lock and the shared Space
settings fence before the canonical release-closure row locks (`FOR SHARE`):
every Project its
checks lock, with its audience, in id order → this person's Space membership
→ Space → the Run's Folder → Rooms and this person's Room member rows → the
Run → Setup, Agent, Folder, Project, egress and each item's owner check.
Projects (`discoverEnvelopeProjects`, `runtimeContext/envelopeAuthority.ts`:
the Run's and control's Project, the Rooms' Projects, the Project of each
automation whose workflow the Run belongs to, the Agent's content ACL
Projects (including its mandatory retained access Project for ordinary Agent content authority; Room-only use instead rests on the locked target Room and its grants), briefing reference/version closures, Reading Method authority, each
Matrix release closure, Brief/Instruction versions, retrieval items, version-bound
Project summary citations and, for a preview, its Work Context's Project and
its retrieval release closure) come
first because Project archive takes the Project `FOR UPDATE` and then cancels
its workflow Runs `FOR UPDATE`. Rooms (the Run's conversation Room, a
`room_recipient` scope's Room, each Matrix closure's Rooms) come before the
Run because "Continue anyway" and the other Room writers take the Room before
its Runs. Both sets are discovered without locks; while the gate runs, a
Project lock outside its held set (`holdProjects`/`assertProjectHeld`,
checked by `lockProjectAudience` and `assertProjectReadableLocked` too) or a
Room outside its set (the Run's Room and the recipient Room are re-derived
under the Run lock) is a 409 (withheld), never a lock taken after the Run. The
`room_recipient` Agent read also rests on the scope's recipient row, its Room
Agent member row and the Room's Agent grants, which are not row-locked: every
writer of a member's status or a grant (`RoomRosterService` add/remove Agent
and User, invitation activation and decision) takes that Room `FOR UPDATE`
first, the scope row is insert-only and a member's Room never changes, so the
Room share excludes them; its Project check rests on the held Room Project
audience. The preview release runs its Work Context check and the retrieval
release closure after the gate, under the same held set. The Work Context
check itself (`assertActiveWorkContextReadable`) locks the effective Project
before the scope rows (session, Room, root Run, workflow execution). A PersonalMemoryGrant (execution-only, and authorizing it
consumes the grant) or any source type no owner re-checks fails closed. Any
refusal withholds the whole envelope — body, structure and provenance:
`result` is null, `withheld` is 1, and a fresh preview may be requested. The
Job applies the same gate to the envelope it produced and stores it only if it
would be released.
The switch also withholds the managed retrieval tools from a Run planned under
an off setup, and narrows them to the chosen domains under an on one
(knowledge, memory, projects → Project summaries, sources; inquiry has no
tool of its own; no choice keeps every tool) — `runRetrievalChoice` reads both
from the Run's frozen setup. It never affects material the person attaches or pins: explicit
references and `input_resource` descriptors reach the turn either way.

## Security boundaries

- A Room-only cross-Project Agent use does not authorize its retained Project.
  Acquisition withholds old Agent instructions, role/persona and Agent-bound
  Skills; automatic retrieval retains only target-Project objects. The final
  Project dependency closure refuses foreign Project context even for a viewer
  of both Projects. Global interactive search/brief tools are withheld because
  their LLM stages do not have a Project filter. Room grants are rechecked under
  the target Room lock before Delivery; generic content reads retain their ACL.
- All acquisition is Space- and instructing-user-scoped and revalidated in the
  Delivery transaction.
- Ranked Project summaries and summaries carried by a Source post-processing
  instruction share one version check. Ranked items retain the publication ID
  and draft version returned by search. Planning drops a hit whose canonical
  version has already changed, and Delivery and stored preview release
  require that original binding. Delivery locks their Projects before
  the Run, then locks the direct publications and the publication or draft rows
  that citation traversal actually resolved. It pins the cited Source
  connections, items, snapshots and evidence rows before re-reading lineage,
  so a concurrent ownership change waits or invalidates the Delivery. A cited
  Knowledge Source names its connections in its `sources` row: Delivery and
  stored preview release also pin that Source's root after the evidence rows
  and then its `sources` row, the order the Source update writer takes them.
  Every Claim those lineages walk is pinned the same way: its root with the
  Source roots, then its `claims` row, then its `claim_sources` rows, the order
  the formal Claim update applier takes them before replacing the edges.
  Each walked lineage records every Claim's canonical edge tuples as read
  (`ObjectSourceLineage.claimEdges`, sorted, de-duplicated, no row ids), so
  every locked re-read here (summaries, Briefs, ranked candidates, a stored
  preview's Notes) and the physical send recheck refuse a writer that only
  moved one Claim's edge between targets the Claim set already reaches. A
  summary citation union resolved in several lineage batches keeps every
  distinct edge set it read for one Claim, so a writer between batches leaves
  evidence the locked re-read never matches. Report and read-only release
  closures do not compare these edges, and the managed tool reply pins the
  ownership rows without comparing them (`pinSourceOwnership` without
  `compareClaimEdges`); Delivery and preview keep their own locked comparison.
  Send admission, the managed tool reply, Delivery and stored preview release
  also pin every Artifact a walked lineage read metadata from (its owning
  Project with the lock-only Projects before the Run, its `artifacts` row
  after the roots and before the `claims`/`sources` rows, or in a Delivery's
  Note group release closure; an Artifact the Reader Artifact plan already
  covers keeps that plan's earlier Source content-phase lock, where `artifact`
  refs sort before `run` refs of the same plan: before its producing Run and,
  for send admission and the managed reply, the calling Run they pass to that
  plan; Delivery has already locked the calling Run (`FOR SHARE OF run`) when
  its Note group closure reaches that phase, so there the Reader Artifact
  follows the calling Run and precedes only the producing Run),
  and compare its owner once held with the one snapshot
  (`discoverArtifactOwnership`) taken before the Project phase: a Delivery's
  Note group release closure receives that snapshot as `artifacts`, never
  re-reading owners after the Run as its baseline, so an owner moved to `NULL`
  or to another Project the reader already holds is a 409 ("Cited Artifact
  ownership changed"). No product writer changes `artifacts.project_id` (the
  matrix writers update content and metadata under their `project_id` filter,
  and the FK's `ON DELETE SET NULL` needs a hard Project delete no server path
  issues), so that regression moves the owner by a synthetic row update while
  the reader waits at the Run. Report and read-only release closures do
  not compare the walked Artifact ids. The formal in-place synthesis requeue
  (`ProjectResearchSynthesisCoordinator.queue` through `advanceOperation`:
  research Project `FOR UPDATE`, then the Operation row, then the matrix
  rewrite of its `source_connection_ids`) therefore waits at that Project for a
  reader holding its share, or holds it first, so the reader waits in its
  Project phase before the Run and rediscovers the committed rewrite
  (Delivery 409, preview withheld, a reply's summary withheld). The regressions
  assert that waiting statement is the audience share `lockProjectAudience`
  takes (`SELECT owner_user_id FROM projects … FOR SHARE`), that the Run is
  still free, and the refusal reason in each order separately. Requeue
  first: the current read request, which waited in its Project phase,
  rediscovers the committed rewrite under its locks and is refused "Invocation
  Delivery Project summary changed after planning" by the Delivery authorizer,
  or by the preview's `authorizePreviewRelease` beneath its public
  `{result:null, withheld:1}`. Reader first: that read is delivered and
  commits, the requeue then commits, and a new read request reusing the
  original planned envelope is refused "Invocation Delivery retrieval source
  policy lineage changed after planning" (its recorded
  `source_connection_ids` no longer match the summary's current ones), again
  with the preview withheld. The owning
  Project never counts as isolated Room content. Protected by real-PostgreSQL
  concurrency regressions over synthetic fixtures through the formal requeue
  in both orders for each entry: Delivery with and without a Note group and
  preview (`runtimeContextPreviewReleaseDb.test.ts`); the managed reply (reader
  first through the reply guard or a Brief reply already holding the cited
  row; requeue first, a lexical Search reply with no Provider stage and a
  Brief reply whose admitted synthesis request is parked in flight, each
  waiting at that audience share with no Space egress advisory lock, then
  withholding the rewritten summary, with the Brief's answer, and keeping the
  rest of the page); and physical send admission (admission first; requeue
  first, a Brief's synthesis admission waiting at the same audience share
  after the Space egress advisory lock, then sending nothing)
  (`managedRetrievalSendDb.test.ts`). Row-level cases
  there call `ensureEvidenceMatrix` alone, without the Project lock every
  formal caller takes first: they prove the reader's `artifacts` row share and
  the locked recheck, never the formal order. `askSendFenceDb.test.ts` covers a
  same-connection Artifact move ignored by a read-only closure and refused by
  the pinning closures; the preview file also covers the isolated-Room content
  check.
  When a Delivery has a Note group (`noteGroups`, formed only with a Delivery
  viewer, from exactly three inputs: each ranked Note; each Note an
  instruction-bound summary binding records in `source_note_ids`; and each
  Note cited by the walked lineage of a ranked or instruction-bound summary,
  an envelope or resumed Brief, or a ranked Note), the roots and rows join
  that group's single release closure
  instead, and their Projects are discovered with the other lock-only Projects
  before the Run. Any other ranked candidate (Knowledge item, Source, Claim,
  Inquiry Thread, Memory entry, Source item or Evidence) whose walked lineage
  reaches a Note does not add that Note to the group, so it never forms a
  Note group by itself; its walk joins the ordered plan below. A stored
  preview walks the ranked Note's full lineage the
  same way (`prepareProjectSourceDelivery` without a Delivery viewer): its
  connections, Source rows, Knowledge Source roots and `sources` rows and
  Claim anchors join the preview's own retrieval release closure as lock-only
  pins (`RetrievalReleaseOptions.lineagePins`), even when the Note is the only
  path to that Source. The Note lineage is the same walk as every ranked
  candidate's below, so its connections, Source rows, roots,
  `claims`/`sources` rows and Claim edges are already taken in the first
  ordered lock plan with a summary's or Brief's; the closure only holds them
  again. A Note-only Claim A that sorts before a summary's Claim B is
  therefore never taken after B. Their Projects are taken before the Run and never count
  as isolated Room content. Once the closure is held, the Note lineage is read
  again; drift is a 409 and the preview is withheld. Every ranked
  candidate's per-item gate locks its own root and reads its whole walked
  lineage (a ranked Claim A citing Claim B through `claim_sources` reads B's
  edges). Before the first content root lock, Delivery and stored preview walk
  those lineages too: the connections and Source item/snapshot/evidence rows
  they reach (a ranked Source item or Evidence itself included) join the
  summary and Brief Source rows, every Space object they reach (the
  candidate's own Knowledge root, cited Claims and their evidence objects)
  joins the one sorted root order with the summary, Brief and Note anchors,
  and each walked Claim and Knowledge Source adds its `claims` or `sources`
  row and Claim edges as above. Every stored preview, ranked Notes included,
  and every Delivery with no Note group take the plan directly in `pin`
  (connections → items → snapshots → evidence → roots → `artifacts` →
  `claims` → `sources` → `claim_sources`), whose root lock covers only `space_objects` rows (Knowledge
  Source and Claim anchors and the Space objects ranked lineages reach); a
  Delivery with a Note group passes its Source rows to that group's release
  closure (`additional`), whose Projects are found before the Run. A
  reader therefore never holds one root while waiting for another the formal
  Claim applier (roots `FOR UPDATE` sorted by id) takes first, and never
  holds a Knowledge Source's `sources` row while waiting for a Source item the
  formal document merge took `FOR UPDATE` before updating that row (a ranked
  Evidence's gate locks the Evidence before its item, but the plan already
  holds both). The ranked lineages are read again under the locks; drift is a 409
  after resumed-Brief refusal and before the summary and isolation checks.
  These roots are lock-only. It refuses changed or unresolved
  lineage on the locked read. The post-processing gate also checks current
  Source policy for the person, Agent and model destination. Projects needed
  only to lock cited summary versions, Knowledge Source roots or Claim anchors do not change
  isolated Room eligibility.
- Project Briefs in the envelope and Briefs already held by a resumed vendor
  session join the same Source ownership lock phase, including cited Knowledge
  Source roots and `sources` rows and walked Claim anchors. Delivery checks the held
  Brief set again under the Run lock and authorizes from the re-read lineage.
  A Brief's citations can reach already-bound summary versions through a
  stored retrieval Artifact. Delivery locks those publication dependencies
  in the same order as ranked and post-processing summaries.
  A concurrent ownership change requests a fresh read. A Brief whose current
  policy refuses delivery still blocks resume and retires the session, even
  when the new envelope also carries that Brief or a stale ranked summary.
- Retrieval injection is audited before the items are returned: cross-person
  rows go to B11's `content_access_logs`; in execution mode the executing Run is
  passed so the person's own injected rows are attributed in the owner's
  `agent_data_read_logs` (`runtime_context.retrieval`, ADR 0030). A failed audit
  injects nothing; a preview attributes nothing to an Agent.
- Delivery revalidates the latest Setup version and its effective bindings:
  an unset Project or Project Folder inherits the persisted Run's binding,
  matching execution-control snapshot resolution. The transaction locks the
  Run and checks live Project and Folder access, including Folder status;
  explicit Setup bindings take precedence over Run defaults.
- A Room Proposal continuation may use its server-created hidden `system`
  message as the current turn only when the message is in the same Room
  conversation, carries the internal-continuation markers, names the same
  requesting user, and that user is still an active Room member. It is
  delivered as `system_approved` input and is never treated as a visible human
  message.
- Policy, credential, external-egress, tool, and budget decisions come from the
  immutable execution-control snapshot; Runtime Context does not reinterpret
  those authorities.
- Sealed replay payloads are separately encrypted and separately authorized;
  normal Run and trace reads expose only safe Invocation Snapshot projections.
- Adapters receive no provider secrets through context and no raw replay body
  through normal delivery reads.
- Delivery is passed directly at the invocation boundary and is never written
  to `CLAUDE.md`, `AGENTS.md`, Cursor rules, or another vendor context file.
  There is no compatibility alias or dual write/read path. ADR 0014 records
  the decision.

## Explicit original Skill packages

Canonical message input parts pin Skill package ids and SHA-256 versions.
Acquisition resolves reviewed `skill_bindings` using the control snapshot's
Project/Agent/user scope, including Setup overrides. Each required delegated
instruction carries original package files; the Gateway rechecks live scope
bindings and complete content before `Delivery.skill_packages` is accepted.
Run-specific source versions retain files on continuation deliveries. Only
accepted Delivery files reach the Host work surface and ACP resource links;
normalized conversion/rendering is not involved in this path. Disabling a
binding or changing stored bytes invalidates an outstanding plan. See
[Skill library](../architecture/CAPABILITY_WORKFLOW_SKILL_SYSTEM.md).

Skill delivery uses the original-package library only: `PgRuntimeSkillProvider`
delegates to `loadSelectedSkills`; acquisition and both Gateway authorization
passes preserve Run scope and revalidate bindings and exact bytes (locking on
the final pass). Hosts materialize accepted Delivery files with their original
hashes and source/planned-item references. There are no normalized Skill
renderers. The Work Skill remains a separate required code contract. Role
system Skills share `Delivery.skill_packages` through their own resolver; see
"Role system Skills and Data Packs" below.

## Role system Skills and Data Packs

AgentVersion stores autonomous resource selections in `context_policy_json.system_resources`
(`skills` stores builtin package keys, `data_packs` stores stable pack ids).
A catalog Role supplies the starting values at creation. The Agent configurer
can change the lists independently. `roleSystemResources.ts` resolves the
Run's pinned AgentVersion against the current system release. A general Skill
opts in with `autonomous: true` and a general Data Pack has an empty
`consumers` list. A role-specific resource requires the Agent's recorded
`source_role_id` on its allowlist. Acquisition and both release gates use
the same resolver. An unknown, unadmitted, unseeded or integrity-failing
resource is withheld.

A plugin's Role (`<plugin id>.<key>`, such as `phd_application.assistant`) also
requires companion admission (`pluginRoleAgentRefusal`), as do Run claim,
tool calls and operations. The instructing person must be able to read the
Run's active Project. The plugin must be enabled for them and, for a
Project-bound package, bound to that Project. Ordinarily the Run's own
active Room in that Project must authorize the person to use the Agent.
If the Run has a conversation, the person must also be in its audience.
Only a recognized [recurring PhD search](../architecture/OFFICIAL_OPTIONAL_MODULES.md#recurring-opportunity-search-and-reminders)
uses the current schedule slot, Project write access and Agent eligibility
in place of the Room and audience checks. Direct chat and an automation
trigger alone grant no access.

On refusal, acquisition and preview plan no Role resources. The preview
release and Delivery gates take `lockPluginRoleAgentAdmission` after the
envelope's Projects and any Rooms and before the Run (Run claim's order).
If admission has since lapsed through disablement, unbinding, loss of
Room or audience access, or revocation of a scheduled search, the gates
reject previously planned Role resources with 409. The admission is decided
against the plugin packages the running server's config activated, so every
gate passes that config: Delivery through the Gateway, and the preview through
`releaseRuntimeContextPreview(db, identity, value, config)` both where the
preview Job decides whether to store its envelope and where
`GET /preview-requests/:jobId` releases it (without it every companion
Agent's preview would be refused).

- **Skill**: required `role_system_skill` delegated instruction, sent every turn;
  its original files ride in `Delivery.skill_packages`, beside up to four
  explicit selections (at most four Role Skills, eight packages in all).
- **Data Pack**: required `system_data_pack` reference item, `domain_approved`,
  sensitivity `normal`. The full pack is a standing item, sent into a fresh
  session and again when the standing digest changes (a new pack release
  included); its text starts with `[Rainver Data Pack: <id> @ <content_version>]`
  so the Agent can cite it. Every turn carries one `system_data_pack` item per
  declared pack, so each Run's `InvocationSnapshot.source_refs` names the
  version it relies on (`payload.data_pack.delivery`):
  - `full`: the pack itself, version `<content_version>+sha256:<hash>`;
  - `held`: the resumed vendor session already holds that exact version (same
    standing digest); a short `… — unchanged` reference with the same version
    instead of the content;
  - `unavailable`: the declared pack is not deliverable now (not shipped,
    hash mismatch, or audience withdrawal); version `unavailable`. A declared pack
    can report this state if its current catalog or immutable publication
    history admits the Role and the session has no earlier delivered copy.
  The Gateway checks each form against the live catalog: a held or full item
  must match the current version and text, and a notice is refused once the
  pack is deliverable again. The Delivery's own metadata keeps message-block
  hashes only; the version record is the Invocation Snapshot's `source_refs`.

Data Packs are code-owned in `server/src/modules/dataPacks/`. Keep each
published release file and its original hash in `SYSTEM_DATA_PACK_RELEASES`,
and point the current-release map at the new version. Startup inserts each
release into `system_data_pack_releases`; reusing a version with different
content, hash, title or audience is refused. A Run can use the current release
only when it matches that published row. The library exposes historical bytes
within the current and historical visibility scopes. Packs are reference data
and confer no tool, credential, or egress authority.

When a native session is resumed, the preview and Delivery gates also check the prior
Run snapshots associated with that session through a launched Run's resume
target, parked session, or reported outcome. An interleaved launch on the same
thread belongs to the session it requested or reported. Every autonomous
resource exposed by those Deliveries must still be authorized by the current
Delivery. Withdrawal, removal, an unavailable previously delivered Data Pack,
or egress refusal blocks native resume with 409; so does a held Project Brief
version whose Source lineage no longer reaches this Agent and destination. A
historical explicit
selection is rechecked against the original message, its author’s effective
binding and package hash in the current scope. It need not be selected again.
When explicit and autonomous use share a package, the snapshot records both
sources and Delivery sends the Skill once.
After the Delivery transaction rolls back, Run preparation retires the
rejected session using the normal Host thread path. The next turn starts
fresh. An unrelated current pointer is preserved. A published update
to the same authorized resource can continue the session; Data Packs with a
changed digest send full content again.

Both Gateway gates re-resolve each item under `FOR SHARE` of the AgentVersion
and the package advisory locks (taken in package id order, as selections do),
compare text, version and files, and refuse a change with 409 `Role system
resource changed after planning`. Both kinds are withheld from an isolated
cross-Project use, like the Agent's own instruction.
Evidence: `roleSystemResourcesDb.test.ts` (Delivery without binding, forged
pack and Skill bytes, provenance change between plan and Delivery, other/no
Role, unseeded Skill and unknown pack; a resumed session's held version, a new
pack release and a broken pack each recorded per Run; the Role Skill beside four
selections; plugin disable, unbind, Room removal and a Run outside its Project
in acquisition, preview and both gates), `roleSystemResources.test.ts` (pack
hashes, allowlists, Role/resource agreement across the catalog, declaration
limits, the Skill and Role evidence rules).


Isolated retrieval evaluates a batch of candidate IDs together before ranking and checks the
returned items again at delivery. Each item keeps its own Project set, including active shares,
its Folder and an evidence item's source item, snapshot and source object. A candidate with
no Project or with any Project outside the selected scope is excluded.


Delivery and settlement use the same Source and content locks in
`runtimeContext/deliveryReadLocks.ts`. Reading settlement takes its additional
annotation, Project and retained-input locks through
`composition/readingReadLocks.ts`. Briefing delivery and publication share
the version-closure fence in `informationDigest/briefing/referenceDelivery.ts`.
