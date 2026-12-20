# Agent Attention

`server/src/modules/agentAttention/` owns a user-level read projection and personal
reading decisions. It owns no Run, Task, message, approval or delegation lifecycle.
Wire contracts are in `packages/protocol/src/agentAttention.ts`;
`semantics.ts` owns the pure identity, retry, grouping and personal-relation rules.
See [Agents](agents.md), [boundaries](../BOUNDARIES.md), and
[security/access](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md).

## Product surface: whole work, not executions

The user-facing frontend presents what was asked for as one work: where it
stands, what it needs from the person and where its outputs are. It has no list
of single Runs, no page for one Run, no per-Run history, identifier, raw error
code or debug output. Runs, attempts, delegations and their diagnostics stay in
the server's records and APIs, and background execution is unchanged.

- **Where a work lives.** Its Task, else its conversation, else the work shown
  in place. `apps/web/src/modules/agent_work/workLinks.ts` is the one rule
  (`workOwnerHref`, `workHref`, `sourceWorkPath`). **View source work** on an
  Artifact, Proposal, report or similar record is that address, never a link to
  the page it is already on.
- **Old `/runs` addresses.** `/runs` opens Conversations. `/runs/:id`
  (`runs/WorkLocatorPage.tsx`, not in navigation) resolves the owning work
  through `GET .../item` and replaces itself with the Task or conversation,
  keeps `WorkDetail` in place for work that has neither, states background
  processing that has no Agent (Agent work that was refused stays unavailable,
  even where its Run can still be read), and otherwise says the work is missing or could
  not be read, with ways to Conversations and Tasks.
- **One state per work.** `WorkOutcome` shows every pending decision at its
  existing controls, then the current result. `WorkProgress` (Task page) and
  `WorkSummaryList` (Home, Today, Project overview) show the same aggregate
  group and reasons. A retry, a delegated step or an automatically recovered
  failure is not listed or announced separately; what blocks delivery or needs
  the person stays visible. A finished Run is never worded as a completed Task.
- **Outputs and options.** `ResultsDrawer` holds saved files, code changes with
  their review and merge commands, plugin data consents, and who may see or reuse
  the work. The current work always has its entry, so its options never depend on
  a file; earlier work that left nothing has none. `ConversationResults` opens the
  same drawer from a Room conversation, an Agent chat and a Project Agent chat.
- **Failures.** A conversation words a failure by its recorded code and never shows
  the code or raw text; a delegated failure its parent still handles is not an alert
  of its own ([Conversation](../architecture/CONVERSATION.md#failure-and-pause-notices)).
- **Home by Space.** Each Space with pending Proposals, assigned Tasks or work
  needing the person is listed, and each kind opens its own list there (work:
  `/agent-work?space=<id>`). Waiting work is counted from the loaded work rows
  (`useWorkSummary`); what those rows cannot place, or a failed read, is said.
- **Kept wording.** Domain uses of "run" remain: Deep Research runs, Experiment
  Runs, "Run now" verbs and instance administration diagnostics. The Job Queue
  (`/jobs`) is one of those: it needs the instance-admin role. Token Usage
  shows no metering subject, attempt number or identifier.

## Identity, responsibility and reasons

A work is a projection of actual Agent execution, identified by a typed
`{ kind, source_id }` plus its source Space. `work_key` is issued by the server;
clients carry it opaquely and never construct a command or infer authorization
from it. Only `execution_kind=agent` with an actual Agent becomes a member;
configuration alone and ProviderTask-only work create no idle Agent rows.

`createAgentWorkResolver` resolves authorized links in this order:

| Source facts | Work identity |
| --- | --- |
| Canonical Task execution link or Plan's source Task | `task`; a validated contract Task disambiguates multiple links |
| Nondelegated group with a Session, or a direct Session | `session`; separate Sessions remain separate even for the same Agent |
| Nondelegated group without a Session | `agent_group` |
| Delegation, parent/root, causal continuation or retry ancestry | The visible ancestor's work; retries stay in that work |
| Standalone Run or unresolved authorized lineage | `run`; hidden locators grant no fallback access |

Task creation `source_run_id` is provenance, not execution ownership. Each member
has one aggregate identity; automation, workflow and autonomy provenance does not
create a duplicate work. Explicitly superseded Room/direct retry results remain
historical members but supply no current reasons or unread results. A Run is
`retry_superseded` whenever any of its assistant messages is marked
`retry_superseded`, including when a later visible reply for the same Run is
present.

`mine` means a member Run owned/instructed by the viewer, a Task whose current
responsible actor is that user, or an open human reason assigned to that user.
Task responsibility reuses `projectWork.responsibleActorOf`, not Agent ownership.
`all_visible` broadens only the authorized read set; general visibility and
approval capability do not make someone personally responsible or grant commands.
Run status, canonical Turn state and Task/Loop state remain independent axes.
A succeeded/degraded turn with an open human question still needs an answer;
terminal execution and reading never imply Task acceptance.

Human reasons are typed `awaiting_answer`, `authorization`, `run_decision`,
`proposal`, `task` or `task_merge`, with their exact source and responsible actor.
Questions remain open until accepted human input on the visible Session branch
reaches that Agent; merely viewing, a failed send, or another recipient/branch
does not answer. The snapshot searches for an accepted reply only when the
visible message explicitly awaits an answer and the Run has no delegation.
Authorization and supervisor decisions use their owning paths.
Pending Gmail application update cards whose mailbox authorization no longer
matches are excluded from attention. The original card remains in its conversation.
Structured `resource` codes come from Run/Host/Turn readers: workspace,
predecessor/dependency, quota and other resource waits are not approvals and carry
no human responsibility. Task merge reasons use the owning blocked-outcome schema
and its responsible actor, separately from resource waits. No reason is inferred
from prose or logs.

Grouping gives a person's open reason `needs_you` priority, then executing work
`working`, then queued/blocked/resource/other-person reasons `waiting`, then
terminal unread work `recently_finished`, otherwise `idle`. Display order is
needs_you, recently_finished, working, waiting, idle. Inside each group the server
sorts by business activity descending, then work_key ascending for stable ties.
A child requiring the viewer promotes its top-level work and identifies the child.
Delegated Runs' own `awaiting_answer` questions are excluded by
`sessions/messagePath.ts` (`delegation_id IS NULL`): they create no personal reason
and do not promote the parent for that question.

## Reading automation and result presentation

Agent Work and the Project conversation list display the same optional
`workspace_integration_status` on a conversation title line. The workspace
reader ranks visible target batches requiring attention first, then work in
progress, saved unmerged work, and completed outcomes, with the latest result
winning within a rank. A prepared candidate whose Run is awaiting review shows
that pause. A prepared candidate whose Run ended requires attention until the
existing integration recovery settles it.
At the same completion time, a published merge takes precedence over a
no-change result, including historical batches adopted by that publication.
A later standalone no-change result still appears as such.
An in-flight batch keeps Agent Work in Working even when its Agent Run has ended
and another batch supplies the displayed warning. Both lists use one title-line status component. It shows a spinner during
Agent or merge work and pairs it with the current merge label when present. Existing human-attention
reasons retain their grouping priority. A settled status remains visible in Idle
within the existing list window and in History until a newer visible user turn.
While a conversation is running, both layouts show the activity indicator in
place of settled merge labels and saved unmerged changes. Once the turn ends,
saved unmerged changes can appear again. Delegation-to-parent
landings do not count as a target merge.

The Agent Work stream carries projection changes as usual. The Project list
refreshes quietly through its existing Project update stream. Both row entries
open the existing conversation, where the Changes card shows branch, time,
and reason. For the native handoff path,
`workspace_integration_completed` remains the existing private Inbox alert
after successful publication.

For background workspace merge Runs, the visible terminal integration notice is
the readable result. Conversation view reports acknowledge that message through
the existing personal read state. Attempts without a visible result notice stay
in the server's records without a fallback unread marker. An existing read of the
same Run result after its notice was posted still counts. Human decisions and
workspace status use their existing projections.

Conversation pickers and Room conversation lists reuse the mounted Project-filtered
Agent Attention store (`all_visible`), including its pagination and SSE invalidation.
They display personal unread dots without acknowledging anything. Work DTOs expose
`unread_session_ids` from the canonical read projection before child pagination,
so a Task containing replies in several Sessions only marks the unread Sessions.
Session-owned works retain the same overall unread indication as Agent Work.
Actual displayed replies still use `useAttentionViewing`; opening a list is not a
view report. These mounted windows share the existing filtered-read capacity costs.

Following collection (`source_goal.purpose=collect`, system/job origin) and
Following theme synthesis (`information_briefing.scope_key=following:…`,
system/job origin) are identified from the persisted Run contract. Their normal
results create no Agent Attention reading subjects, including previously unread
results. The current list and its snapshot exclude routine executions before
ranking, counting and paging. This covers Following work, automation-origin
turns (including Gmail checks), autonomous Runs and their background children.
System/job runs also qualify when their frozen input identifies a Gmail
delivery or a scheduled PhD search, or when the source annotation policy and
Space-wide sweep source identify routine annotation. Annotation bound to a
specific Project monitoring operation keeps that operation's presentation.
An explicit manual automation fire uses the recorded fire provenance and stays
visible. Workspace integrations and Task-owned work retain their own handling.
Routine Runs with a current reason assigned to the viewer still appear under
Needs you. Routine Runs in a mixed conversation do not move its row or supply
its current-list badges. History and authorized item reads retain all
executions, including routine outcomes and failures.
Content updates use the existing clearable Inbox pointers, owned by Reading.

A non-conversation detail presents the work's current result directly
(`WorkOutcome`): a pending decision first, else what is still going, else the
latest result. Its successfully loaded Turn is acknowledged; once an ended
current result is displayed, that same work's earlier results (ended no later)
are read with it, because they have no row of their own. Newer results stay
unread. There is no execution list or technical-details section. A conversation
continues to own its turns. Loading child pages does not acknowledge
undisplayed results; existing revision/CAS guards still apply.

Conversation details additionally mount the canonical `ConversationRunControls`
for every loaded `run_decision`/`authorization` reason, even when a background Run
has no transcript message. This is a decision card, not an execution history.
Presentation context suppresses the same repair controls in an embedded workspace
card; every surface reuses the same commands and controls. Pending actions never become an implicit approval through reading.

## Readers and authority

`repository.ts` reads authorized source facts in batched queries,
with `runReadSql` (including Room and Project access), Task/proposal predicates,
and actual effective content levels. The materialized `session_meta` resolves
the read gate, head branch path and private-channel flags once per referenced
Session. Only the Run's own Session supplies the WeChat personal and private
participant exclusions, even when its group supplies another title or Session.
Runs with no Session or no flags retain their existing visibility checks.
A lateral projection extracts the chat turn and expands each Run's output
and contract JSON once for the lightweight fields used in the list and receipts.
Workflow origins use unioned index probes, `chat_completed` event lookups run only for
succeeded/degraded chat turns, and `baseline()` reads first before inserting on
conflict when absent. `conversationIntegrationSummaries` (`projectFolders/workspaceIntegrationSummary.ts`)
resolves readable conversation workspaces and each Session's latest visible user
message once, filters non-displayable and user-superseded batches before recursive
contributor authorization, and checks contributor readability in a single set-based
CTE instead of per-batch correlated scans. That batch hide matches
`workspaceContributorsReadableSql`: any unreadable contributor withholds the
conversation summary. `workspaceIntegrationSummaryDb.test.ts` compares the two
gates on real PostgreSQL. Session projection additionally uses the
Session owning reader's direct-user / active Room-roster gate. Full Run access
alone cannot expose another person's direct conversation. When a Run/group has a
Session, its group title uses the same Session read gate, including active status.
An unreadable or archived Session therefore falls back to a generic work title
unless an independently readable Task supplies its title. Its Runs fall back to
their own `run` work (or stay in their Task) with `run_result` subjects in place
of the reply `message`; those results are the already-delivered replies under
another identity, so they are read by default and never become a new notice
(`readModel.sessionDetached`). Standalone groups
without a Session retain their own full-access title. Summary-only members
have no message, question or Turn-body subjects. Member counts count only readable
Agent Runs; ProviderTask anchors never become unnamed Agent members. A visible
Run is never dropped just because an ancestor, retry predecessor, Task or Session
cannot be read. The indexed resolver retains its closest resolvable visible work,
or issues its own `run` identity on missing, ambiguous, cyclic or cross-Space
lineage; a retry chain with such a gap supersedes nothing. Inaccessible ancestor
and Session/Room/group/delegation locators are withheld; a fallback is not a new
content grant.

`readModel.ts` reuses the shared pure semantics with a per-batch identity cache,
batch Run indexes, one-pass retry supersession and indexed extra subjects. Plan
and autonomy joins each return at most one deterministic provenance row per Run;
a second defensive Run-id deduplication prevents member/result multiplication.
Task links and Plan source Tasks precede Sessions. Current attention excludes
explicitly superseded results while retaining historical membership.

### Current-work summaries and refresh

The first build reads all authorized lightweight candidates and computes work
identity, visibility, pending decisions and reading state. PostgreSQL applies
retention, counts and cursor ordering. There is no recent-N cutoff. HTTP list,
fallback snapshot and stream readers for the same account on one pool share
in-flight work and the current projection. An unchanged default page needs
only the baseline and revision checks.

`workSummary.ts` stores one compressed, replaceable row per viewer in
`agent_attention_work_summaries` after the source transaction releases its
connection. It contains the bounded first child page of each currently
eligible work across `all_visible`, the complete notice keys and classification,
the version, unread count and live wait observations. No message bodies, Run
outputs, full history or credentials enter this row. Reopening after disconnect
can restore the current list, filters and pagination from it. History requests
use the complete facts and load them on demand. Item reads and commands still
go through their own source gates.

A reader checks a versioned digest of the viewer, immutable baseline, active
Space source revisions, global revisions and personal reading revisions inside
repeatable read. The stored snapshot cannot come from a later clock. Proposal
deadlines, the retention boundary and live Host waits are checked separately.
Reuse ends within 24 hours. A later build replaces the row, and account deletion
cascades to it. The stored summary is optional. More than 2,000 eligible works,
30,000 signals or 8 MiB uncompressed bypass persistence without truncating
results. The cold build, broad invalidations and oversized viewers still pay
the cost of a complete projection.

With live facts, a personal reading change reloads only the viewer's decisions.
`progress.ts` can refresh a Run's status, attempt or chat completion through the
same authorized reader when every changed writer slot connects directly to
its previous transaction and names a single known Run. The projection reuses
unchanged work objects and their hashes. Mixed changes, multiple Runs on one
slot in a transaction, skipped revisions, changed membership, ACLs, expiry or
missing facts require a full rebuild. A changed workspace wait can reproject
the affected work from live facts. Every refresh rechecks aggregate eligibility
and notices across all works.

**Reuse / Dependency Check** — This uses the existing PostgreSQL writer slots,
canonical projector and retention query, with Node's asynchronous zlib for
bounded storage. A separate cache service would still need the same database
snapshot to validate membership and access. No new dependency or background
worker is required.

Each tab keeps its own authenticated SSE connection and the Web Lock coordinates external alerts.
Active streams for one user share completed and in-flight projections after a repeatable-read
transaction pins its current active Space IDs and the same revision vector for those Spaces,
its personal reading decisions, and global inputs. Database triggers update the vector in
the transaction that changes a source or an ACL. Each concurrent PostgreSQL writer uses its own
reusable backend slot, so commits in either order and rollbacks produce the corresponding visible
vector. An unrelated table write, an ordinary Run log event, a token-only output update, a Host
heartbeat or an idle queue claim preserves the vector. Messages and Run changes in a Space the
user has not joined preserve it too. Moving a source marks both Spaces. Membership changes appear
immediately, including losing the last Space. Gmail connection changes that affect application
digest proposal eligibility invalidate the connection's Space. Connection telemetry preserves the vector.
Host authority, automation links without a Space ID
and table truncation use global revisions. Proposal card placement changes
invalidate the affected Spaces because they can change a Run's visibility.
The last active reader releases the in-memory facts and projection.
[PostgreSQL backend slot lifetime](https://www.postgresql.org/docs/18/monitoring-stats.html#MONITORING-STATS-FUNCTIONS)

Item/PATCH traverse only the authorized connected lineage, batching each frontier
with visited Run and Session/group sets. Task/Plan links seed traversal; explicit
ancestry, continuation and retry edges expand it. Indexed predecessor/Session
lookups and separately authorized dependency locators avoid per-row reads. The
list/item source snapshots are repeatable-read; PATCH uses the transaction and
subject lock below. No list member loads a full Turn body or tool/Host log.

Active work, open reasons and unread subjects survive the current-view window.
Standalone Run entries go to History once they are idle and read, including
older executions whose background provenance is unavailable. Conversation,
Task and Agent group work expires 24 hours after server business activity, including the
exact boundary. Reading cannot extend that time. History uses the same sources
and authorization, with optional inclusive `since` / exclusive `until` bounds.
GET list/item intentionally create a missing personal enablement baseline with
insert-on-conflict before opening their read snapshot. `GET item/results` and
`GET conversation` are pure reads: inside their read snapshot they use the
existing baseline unchanged, or the statement time when none exists yet (the
value an enabling read would record), and never insert one, whether access is
granted or refused. This is a personal reading
initialization write, not a business lifecycle change; later GETs cannot reset it.
An immutable per-user `agent_attention_baselines.enabled_at` suppresses ended
results older than 24 hours before first enablement; current open reasons and
new results on old Runs remain eligible. A later Space membership does not reset
this baseline.

## HTTP usage

List, item and read-state endpoints use the session user. Active Space is not aggregate authority;
query/body `space_id` selects an independently reauthorized source.

- `GET /api/v1/me/agent-attention`: `scope=mine|all_visible` (default mine), optional
  `space_id`, `project_id`, `group`, `view=current|history`, `since`, `until`,
  opaque `cursor` bound to scope/Space/Project/group/view/time filters, `limit` (50 default, 100 maximum). Returns `items`, all five
  complete `counts`, `next_cursor` and server `as_of`. Group filtering does not
  reduce counts. all_visible never broadens content or command authority.
- `GET /api/v1/me/agent-attention/item`: `space_id`, `kind`, `source_id`, optional
  opaque `runs_cursor`. Returns the current work and a child page (`boundWork`,
  from the projection's member index): the work's own Task/merge reasons and
  subjects first, then member Runs each followed by exactly the reasons and
  reading subjects that belong to them, cut so `runs`, `reasons` and
  `read_states` each stay within the wire cap of 100. A Run and its subjects
  share a page unless they alone exceed a cap; the remainder then continues on
  the next page, which clients append. A subject never precedes its Run. The
  list and stream use the first page of each work. `visible_run_count` is the
  full authorized member count; `runs_next_cursor` advances the window. Missing, deleted,
  hidden and cross-Space source identities return 404. A `run` identity that
  belongs to a larger authorized work returns that work (`findOwningWork`); it
  searches only authorized members and grants nothing new. Only this reader
  resolves an owner: `item/results` and the read-state command match the exact
  identity and answer 404 for a member Run of a larger work. Send them the
  `identity` a returned item carries, as the web app does, not a Run id from a link.
- `GET /api/v1/me/agent-attention/item/results`: `space_id`, `kind`, `source_id`,
  optional opaque `cursor`, `limit` (10 default, 50 maximum). The same item
  authorization; returns `{ runs, next_cursor }`: the work's current member Runs
  (superseded retries excluded) newest first by immutable Run creation time, then
  Run id. The keyset cursor is bound to the work, so a Run created between pages
  appears before it and never shifts a later page; another work's cursor is 422.
- `GET /api/v1/me/agent-attention/conversation`: `space_id`, `session_id`,
  optional `cursor`, `limit` (as above). The caller is resolved from the session
  alone (`resolvePerson`): `space_id` names the conversation's source Space, not
  a browsed one, so it never reaches the browsed-Space membership check and its
  403 (a revoked member would otherwise learn the conversation exists). Before
  reading any of its data, the
  baseline or the cursor, `assertConversationReadable` (sessions module) passes
  the source Space's active-membership gate (`listReadableSpaces`: active
  person and active membership), the conversation channel's own visibility
  (`getVisibleSession` with WeChat personal conversations excluded, as on the
  Session pages) and the Session's attention read gate
  (`attentionSessionReadSql`: direct owner, or active Room roster and
  conversation audience, Project readable, Session active). Every refusal is the
  same 404 (a refused conversation with a bad cursor is 404, not 422), so
  missing, foreign, revoked and WeChat conversations look alike. It then
  projects the works connected to that Session. Returns `reasons` owned by Runs
  that speak in that Session (directly or through their group; a question must
  also name it), each once; `task_ids` of Tasks whose Runs speak there
  (navigation only); and a results page of those Runs in the order above,
  whichever work (Session or Task) they belong to. Task/merge reasons, other
  Sessions' questions and the same Task's Runs elsewhere stay out. It writes no
  reading state; reading never closes a reason.
- `PATCH /api/v1/me/agent-attention/read-state`: strict body with `space_id`,
  typed `identity`, exact displayed `subject`, `state_version`, and
  `action=read|unread`. `user_id` is rejected. Returns the updated subject state;
  stale reading decisions or changed source revisions return 409 with
  `error.metadata.current` (the typed UI consumer reads it).

- `POST /api/v1/me/agent-attention/views`: strict body with `space_id`,
  `session_id` and a combined 1–200 displayed `message_ids` and optional
  `run_results`. A finished turn without a reply can report its Run ID,
  attempt and exact result revision when displayed. The server resolves the
  authorized work and writes still-unread subjects in that transcript,
  including manual unread. The response reports the number of writes and
  current states for the displayed subjects and older conversation subjects
  read through them. Already-read displayed subjects return their current
  states too. The client applies them by exact revision and reading version,
  and updates attributable conversation badges from the same receipt.
  Proposals, authorizations and other pending actions retain their own
  decisions. Automatic view reports require a visible document with window
  focus. Returning to an already open conversation reports what it displays
  without another click. Reports retry transient failures while the view
  stays in the foreground and no manual reading decision has paused it, reusing the operation
  key for the same displayed batch. Current clients opt into result versions
  and conversation attribution on the streams, preserving older frame layouts.
  The aggregate unread badge counts unread results separately from pending
  actions. Confirmed changes visible in its local result window update that
  count before the next authoritative stream frame.

Both writes are keyed person-scoped core commands (strict DTOs, mandatory
policy audit and receipt in the canonical writer transaction). The REST wire
uses operation success envelopes; typed clients retain the subject state and
`{read_count,read_states}` return shapes. The Personal Space owns receipts only.
Current source audiences and the connected Run/Task/Room/Session/grant closure
are discovered, locked and rechecked through commit; replay reauthorizes its
subjects without reapplying a later read decision. The query/stream APIs and
Agent fields retain their existing contracts.

Opening a parent summary grants no bulk acknowledgement, and child pages do not
write reading state. Reading does follow chat order within one transcript: each
readable Session of a work has its own read cursor, the latest of (a) the newest
`message`/`run_result` subject of that Session the person confirmed on any
surface and (b) the person's own latest `role='user'` message in that Session —
replying is reading everything before it there. That Session's older replies and
results are read (`readModel.ts`, derived per read from `messages` by
`(space_id, session_id)` through `ix_messages_space_session_created`; nothing is
written for them), so the newest reply of a long Room conversation is enough and
history seen or answered elsewhere does not stay unread. A subject at the same
instant, anything newer than the cursor, replies in another Session of the same
(Task) work, a delegated child Run's own `run_result` (not a reply in its parent's
transcript) and the non-sequential subjects (task, merge, proposal, authorization,
decision) keep their own state. A manual unread holds until the next view of that
message or an own reply in its Session made after the decision
(`agent_attention_read_states.updated_at`). A manual
unread increments the version, so an older preview effect cannot consume it;
a later explicit open confirms the new version. A new attempt or message revision
also invalidates the older callback. Source revisions are compared for equality,
including attempt identity, never ordered by digest or across Run event indices.

`readStateService.ts` owns the transaction and per-user/subject advisory lock;
`admission.ts` passes discovered Run IDs into `facts(..., { selectedRunIds, includeReads: false })`
and reuses its locked admission within the same host-branded operation transaction
(`authorize` → `execute` and replay `authorizeResult`). Under `pg_advisory_xact_lock`,
`changeReadState` and `recordViews` refresh only the user's baseline and
`agent_attention_read_states` rows (`readStatesForRuns`) against the already-locked
source facts rather than re-running full source discovery; after CAS writes,
`recordViews` merges written rows and reprojects conversation cursors in memory
(re-reading only `agent_attention_read_states` if a concurrent CAS conflict
occurred). `repository.ts` writes all displayed unread decisions in one SQL
statement. Version zero may only create an absent row. A later version may
only update the row at exactly that version. A stale single decision returns
409. A batch counts the successful decisions and reconciles any conflicts
without replacing a newer manual unread. Read-state changes also initialize a missing
enablement baseline through this repository within the same transaction; an
existing baseline is never reset. `agent_attention_read_states` has User and
Space FKs, a logical subject unique index and a user/Space lookup index. Polymorphic
source references are verified from live authorized work, never from reading rows.
Read records cannot resurrect removed sources or revoked membership. Baselines
and reading rows contain neither content nor business lifecycle state; only this
module writes them. No reading operation answers, approves, resumes or completes
anything. Operation descriptors are navigation hints, not command authority.

`GET /stream` and `/snapshot` add the aggregate feed described under
[Global aggregation and delivery](#global-aggregation-and-delivery).

## Verification

`server/test/agentAttentionDb.test.ts` and `agentAttentionLineageDb.test.ts` use
the shared real PostgreSQL fixture, `domainSeeds`, `resetTables` and
`moduleServer`; they protect questions, retention, attempt revisions, retry
members and reading on their production paths.
`workspaceIntegrationSummaryDb.test.ts` uses the same PostgreSQL fixture to
compare conversation summary hiding with `workspaceContributorsReadableSql`.
`agentAttentionConversationDb.test.ts` covers the conversation and results reads
(strict per-conversation reasons, keyset pages stable under new Runs, bound
cursors, Session gate refusals). `agentAttentionSemantics.test.ts` stays pure and covers only the shared functions
production calls (resolver, retry supersession, grouping, `mine`, baseline).
See [Commands](../COMMANDS.md) for package-scoped verification and migration
creation. Migration `0001_agent_workbench.sql` includes the attention read-state
tables and the retry-predecessor and session-lookup indexes (the unpublished
development migrations were folded into it, together with this plan's other
schema changes). These
are generated from Drizzle declarations and append to the baseline; no running instance migration
is part of development verification.

## Shared conversation entrypoints

The existing web conversation area now supports an explicit source `spaceId` on
ConversationSurface/preflight, propagated through nested reads, input resources,
Proposal decisions, Turn streams and Run controls. Direct ChatPanel uses its
Agent's source Space. `ConversationScope` aborts work on destination changes and
`ConversationLink` keeps navigation in the source Space. Every surface uses
`ConversationRunControls` with `runs/useRunActions`; authorization reconciliation
never also resumes a Run, and every command rereads its canonical Run. A failed
reread after a successful command is a separate `refreshError` note, not a command
failure, so the person is not invited to repeat an applied command.
Room and direct-chat message rows carry `data-message-id` so Agent Work can
bring an exact message into view; the attribute is presentation only.
Every conversation surface (ConversationSurface, direct ChatPanel) calls
`useAttentionViewing(spaceId, sessionId, { messages, ready })`: once its transcript
has rendered it hands the displayed message ids, each with a fingerprint of the
shown body and open-question flag (`shownVersion`, the inputs the server's message
revision covers, never the revision itself), to the Shell provider's `ViewReporter`
(`agent_work/viewReports.ts`). Each mounted surface registers separately; a
Session reports the union of its surfaces, and one surface leaving or changing
its set never removes another's. Each Session debounces and runs one serialized
loop of `POST .../views` batches of at most 200 ids, sending only ids whose
displayed fingerprint that surface has not yet reported successfully while the tab
is visible. A reply updated in place (the placeholder written while a Room waits
for approval, then the final body under the same message id) is therefore reported
again; rerendering an unchanged body is not a new view and cannot consume a manual
unread, and a paused open's surfaces still wait for another open. A body that
changes while its report is in flight stays unreported. Direct chat's client-only
streaming placeholder ids are not reported; everything displayed
is reported again when the tab returns or reconnects. A failed batch stays
unreported and is retried by the next display change or return. It never learns
revisions or work identities. Reading reports survive delivery-coordinator
initialization and StrictMode effect
replay; opening a conversation never suppresses its new-revision alerts. A surface
outside the provider reports nothing. Agent Work consumes these entrypoints; the
authenticated Shell owns the aggregate provider described below. See
[Conversation](../architecture/CONVERSATION.md) for the existing sender/update
paths and explicit preflight behavior. The aggregate provider owns no conversation content or execution lifecycle.

Every send and Run command also reports an in-flight **row hint** to the Shell
provider's `LocalActivityStore` (`agent_work/localActivity.ts`, hooks in
`useLocalActivity.ts`): Room sends (`ConversationSurface` send, live-input resend,
opening a discussion), the direct ChatPanel send, a Room Proposal decision that
continues the conversation, and `useRunActions` (approve, reject and resume as a
decision; stop and abandon as a stop). Each hint names its exact source Space and
conversation or Run (and authorization request); quota recovery reports nothing.
Hints are presentation only, never written or sent, and outside the provider the
reporter does nothing.

The reusable Room composer scopes file search and snapshots as well as image
input. The conversation controls retain their explicit stop command. Signal composition uses the compatible listener-based helper.

Shared Room/Run request controllers are also released after normal completion.
`WorkOptions` offers sharing and Save as workflow in the work's own Space,
whichever page it is open on; see [Runs and outputs](../architecture/RUNS_AND_OUTPUTS.md).

## Web workbench

`apps/web/src/modules/agent_work/AgentWorkPage.tsx` is registered as a personal
built-in module at `/agent-work`, inside RequireAuth. The desktop Global Rail,
mobile bottom tab and Home button link there without a Space prefix. The rail
and mobile tab show a red dot when either personal needs-you or unread-work
count is nonzero, with both counts in the dot's accessible label. The Home button
shows both counts numerically, including zero. Filters
(scope, source Space, Project, group, current/history and history start date)
are local state; they never change URL active Space. The browser remembers the last conversation opened in Conversations (formerly Agent Work) for each account.
The personal assistant and its private participant Sessions stay outside the directory and attention projection. The personal assistant stores a marker and reads through the
[account API](agents.md#account-personal-assistant). A directory selection
stores only source identifiers. A specific Project is read again by ID in
its source Space, including when archived. A Room selection must then match
the authorized conversation list with `enrol=false`. A Project sidecar expansion
takes precedence and consumes the handoff only after Space, Project, Room and
Session match. The page is keyed by account. Following a rail or notification
link back to the same path keeps the directory, editor and unsent references.
Only a navigation matching a new handoff in the signed-in Shell replaces the
current target. Changing tabs or filters preserves a pending handoff.

If the membership read fails temporarily, Conversations withholds its contents
and offers Retry to fetch memberships again. It retains the remembered address
and in-memory handoff until membership can be checked. A refusal or a successful
list missing the source Space ends that restoration. A transient failure while
resolving the Project or Room offers Retry above all list views and retains
the task focus, chosen recipient and current file in memory. A refusal, missing
target, new selection of a different conversation or leaving the page discards
those references. Files & Code flushes the file before navigation and the normal
send still validates the reference. The shared editor restores text and explicit
attachments through the ordinary Session draft path.
For a work selection the page looks it up by its source Space and identity, even if it is
outside the current list window. It opens only if the current item still allows
conversation access. This authorized response supplies the first detail page
for that open. A source change during restoration, a membership reload or an
explicit refresh requires a new read. Selecting a row always authorizes the
detail independently of the list. Explicit row selection or filter changes take precedence over
an automatic restore from browser storage. Expanded members and list scroll position remain page-local.

The page is built from the shared UI primitives other modules use (the Tasks/Runs
page header, `Select`, `SearchableSelect`, `PanelResizeHandle`, `DatePicker`,
`Label`, `Badge`, `EmptyState`, `Skeleton`), not module-local controls; copy stays in the `agent_work` i18n
namespace. The page header is one compact row: title, `as_of`, the freshness
(and refused-delivery) status badge, a Notifications menu and the page's only
Refresh. Delivery controls (sound, desktop alerts, tab coordination) sit in that
anchored Notifications popover with separate checkboxes. It opens over the list,
so it does not change the list position. Freshness and the pending-sound notice
stay visible while it is closed. Icon-only header controls on phones carry names
and tooltips. Filters live in a collapsible panel at the top of the For me view, closed by
default at every width. Its toggle is a named icon control beside the view tabs
in the list column's single toolbar row, with an active-filter count (scope,
Space, Project, group, history and its start date, with readable text for the
number) and the scope/window summary as its tooltip. The history start date uses the
shared `DatePicker` with its opt-in `portal` calendar, so the list column cannot clip it.

The **Project** filter is a searchable picker (`ProjectFilter` over the shared
`SearchableSelect`), not an id field: the person finds a Project by name and the
choice is applied as the exact `project_id` the list endpoint already matches.
Its options come from `GET /projects` (both statuses) read in each source Space
with that Space's header, so each read is reauthorized there: the chosen Space
alone, or every membership Space when the Space filter is All Spaces. Reads
start only when the picker opens (and repeat on each opening), and each Space's
list is read completely, every page as one verified `list_version`
(`readWholeList`, the same verified-prefix rule as the directory, retried while
it keeps changing). Each option shows its source Space and the viewer's access
(Can edit / Read only / Listed only for a Space admin who is not a member, plus
Archived), so same-named Projects stay distinct; the chosen Project's trigger
reads `name · Space`. Space names may repeat too, so the Space filter and these
Project lines share one label per Space (`spaceLabels.ts`): a repeated name adds
the first fact that tells that group apart (Space type, else creation date,
else the start of the id), and a unique name stays bare. Search matches name, that line and the id. A Space whose
list failed, kept changing or was refused is named in the picker with Retry
(not for a refusal) while other Spaces' Projects stay listed; a refusal removes
that Space's rows. The All Projects option and the trigger's clear button
remove the filter. Changing the Space filter keeps the chosen Project when the
new Space is its own or All Spaces; otherwise the Project filter is removed and
a status line says which Project was cleared and why. Filtering semantics are
otherwise unchanged. The list
renders groups that have work (complete server count above zero or loaded items)
in server display order. A group filter limits the list to that group. Empty
groups share one muted line only when at least one group has work. A loaded
page with no items shows the window's `EmptyState`. Refresh rereads the list
and the conversation directory's expanded levels even when the directory is
hidden, and retries item and nested content reads for an open detail. The
detail has no second refresh control.

**Desktop workspace.** From `md` the list and detail sit in one shared frame
(one border, no gap or inner card borders). The two toolbar bottoms align,
and the transcript fills the detail pane. A 1px line between the panes is the
shared `PanelResizeHandle` separator: drag it, or with focus use Arrow keys
(16px), Home/End for the bounds and Enter to hide the list (`useListLayout`).
The list keeps at least 280px and at most 720px, and the detail at least 360px;
the shown width is the person's dragged width clamped to the current frame, so a
narrower window shrinks the list without forgetting the choice, and before any
drag the list takes 36% of the frame. The list toolbar's named Hide list control
(and Enter on the divider) collapses it. The frame's left edge then shows a
named, outlined Show list control beside any nonzero personal attention counts.
Focus moves between the two controls. A hidden list stays mounted at its
width, `inert` and invisible, so both views, filters, loaded pages and scroll
positions survive, as do the open detail, its draft and transcript scroll (list
and detail scroll independently). Width and hidden state are remembered per
account in this browser. Phones keep the earlier single-column flow. The
two-pane decision follows the measured frame, not the window: when the frame
cannot hold both minimums (for example an 820px window with the Global Rail
expanded), a desktop also shows one pane at a time, list → detail with the
compact header's Back, without the phone's Shell chrome handoff. Widening the
frame (collapsing the rail) restores the shared frame with the draft, and a
hidden list stays hidden only where both panes fit.

In the detail pane, work with an authorized reply conversation
gives the available height to that conversation. The desktop detail header is
one row measured by its own width and has no Back (the list stays beside it):
from 640px it keeps the title, the
first navigation link (Open full conversation, else Task/Proposal), the named
Results icon and Mark unread, with further links in a named More actions menu; a narrower two-column
pane shows Mark unread as a named icon with a tooltip and moves every link
into that menu so the title keeps its width. The menu scrolls within the
available viewport height. Recipient and write-authority notes sit directly above the
transcript. It has no duplicate member (Run) list or execution-ID rows:
the shared conversation owns turns, history and execution controls. Work without
an authorized conversation retains the separately scrolling member list and
expandable execution details in the remaining height.

### Left column views and the conversation directory

**Recent** explicitly requests the complete authorized directory. Each Space
reads active Projects and direct Sessions through `readWholeList`, then each
Project in sequence with enrolment disabled. Unstable lists and failed reads
are omitted with a visible warning. The browser deduplicates by Space and
Session, sorts by latest Room message (creation for empty conversations) or
direct Session update, and displays twenty at a time. Within one account and
membership set, refresh keeps the displayed rows while reading. Changes during
a scan schedule one subsequent scan. A refusal withdraws old rows from that
Space immediately. An open detail entering a denied state invalidates Recent
once. Further refusals leave the replacement scan running. An authorized read
allows a subsequent refusal to invalidate it again.
Account or membership changes discard the old result and
cancel the scan. Recent uses the same status and work opening rules as
the tree. The assistant stays pinned separately, outside these lists.

The list column has two views in one shared `Tabs` control: **For me** (the
existing personal list with its filters, groups and counts) and **All
conversations**. Both stay mounted; switching hides the other view, so the open
detail, its composer draft, the For me filters/scroll and the directory's
expanded levels and loaded pages are all kept. Recent has its own scroll area.
The hidden directory pauses reads and rechecks expanded levels when shown.
The For me tab shows a numeric badge for each nonzero personal needs-you or
unread-work count from the Shell. When either badge is visible, the tab’s
accessible name includes both counts.
A For me row marks **Needs action** (its `needs_you` group) separately from
**Unread**; work without a conversation (Task-only or standalone Run) keeps its
row, and a Task replying in several Sessions remains one work as projected.

`ConversationTree` lists every conversation the person can read, by
Space → Project → conversation, plus each Space's **Direct chats**. Spaces come
from the loaded membership list; a single Space starts expanded. Each level
loads only when expanded, with an explicit source Space on the existing
endpoints, so every read is reauthorized in its own Space (B4): active Projects
(`GET /projects?status=active`), a Project's Room conversations
(`GET /projects/:id/conversations?enrol=false`, the Room membership/audience
gate as a pure read: expanding, paging or refreshing never enrols the viewer in
the mainline or changes a roster, so only Rooms they are already in appear;
entering the Project keeps its enrolment) and the
caller's own direct sessions (`GET /sessions`, whose rows name their Agent).
The tree only requests expanded levels. Conversations that never ran and direct chats outside Projects appear
as their owning lists return them.

`usePagedNode` keeps each level a *verified prefix* of one version of the
server's list. The three directory lists return `list_version`: `count:sum` of
a 64-bit hash of every row's id and sort keys over the whole filtered list.
`listPageSql` (route utils) selects the page, `total` and `list_version` in
one statement — one snapshot — so they always describe the same list, also for
an empty list (total 0, version null) and a page past the end (no rows, the
list's real total and version); `listPageOf` strips the list-level columns from
rows, and Room conversation items are built field by field to stay within the
strict `ProjectConversationSchema`. Load more asks for the next page and accepts it only under the
version the shown rows were read at, with every row new. Any change between
pages changes the version: A B shown and the list now X B C D at the same total
(an anchor row and total alone would pass this and show A B C D), D jumping
first, an insertion or a removal. The level then rereads its prefix from the
start instead of skipping, repeating or keeping a row that is gone (up to
three attempts, then a distinct "kept changing" state with Retry that keeps the
last consistent rows). A continuation without a version or with no rows is
treated as changed. Offsets therefore count server rows, never deduplicated
rows, and every accepted page adds at least one row, so no request repeats
without progress. Load more and Retry are ignored while a read runs; a refresh
supersedes it and rereads at least the loaded count, replacing rows only after
a consistent read. Rows stay labelled on a transient failure with Retry; a
refused read removes the level. The directory rereads expanded levels on
explicit Refresh and, at most every 10 s, after the attention source-revision
vector changes. The directory's attention window requests each next cursor at
most once, so a page that returns its own cursor stops instead of looping.

Row and level status comes from one `all_visible` window of the Shell
`AttentionStore`, mounted only while the directory view is shown and paged to
completion (the existing filtered-window costs apply). A conversation shows
**Needs action** when a needs-you work's question is in it (or it is that
Session's own work), unread and running/merge status through the shared
`ConversationRowStatus`; a Project's own `is_running` and integration status
also apply. Space, Project and Direct chats levels show distinct needs-action
and unread counts of distinct work keys; unread excludes works needing action.

A Project conversation's `is_running` is one directory read, so it can be older
or newer than the attention projection; which response arrived last never
decides. The row compares server state instead: `running_runs`, the Runs that
`is_running` rests on with the `status_version` each had in that read (see
[Rooms](rooms.md)), against the projection's `status_version` of the same Runs.
`runs.status_version` is owned by the database (a trigger bumps it on every
status change under the row lock and refuses direct writes), so it orders two
reads of one Run even when the same id fails and is requeued, or is held for
review and resumed. The row stops showing running only once every named Run is
listed by this Space's window at a **higher** version whose status is not running
(ended, or held for review), and no projected Run of the conversation is running.
A late projection of an earlier state (a failure since requeued, a hold since
approved), an equal version that disagrees, a missing version (an unreadable Run,
an older server, a stream-frame Run) or a Run not listed yet (B starting while A
ends) leave the directory's answer in place; a real end or hold after the read
has a higher version and clears the row as soon as the projection lists it.
Background reread throttling is unchanged.

**Immediate command feedback.** While a hint is pending, only rows of its exact
source Space show it, beside (never instead of) the row's own state: a
conversation's own Session work in For me and its directory row show **Sending…**;
the For me row whose Runs or reasons include the commanded Run, and that Run's
directory conversation, show **Submitting decision…** or **Stopping…**. The same ids
in another Space never match. Pending hints claim no result: Needs action, reasons
and unread stay as projected. A failure, abort or unmount (switching conversation
remounts the surface) ends the hint at once, so the row returns to the server's
state while the surface keeps its existing error, draft and retry. Concurrent
requests have separate hints; one ending never clears another. Once the server
accepts, the hint converges on the confirmed result instead of disappearing: a send
keeps its conversation's row running until the context's whole window (every row
For me or that Space's directory read) lists **every** Run the receipt named;
seeing one of them listed or ended says nothing about the others, and a row that
only lists one of those Runs (not the conversation's own) shows no running hint. A
Room send is confirmed from the server's acceptance receipt (`roomsApi.sendMessage`
`onAccepted` carries its Run ids) before the message is read back, and the surface
starts watching those Runs at the same moment; a failed reread is then reported as
a reread problem (a warning that the message was sent and is reloaded), with the
draft already consumed and its key spent, so the row and surface do not fall idle
and nothing invites sending it twice. A live-input resend is treated the same and
leaves the delivery's resend offer once accepted. A confirmed decision hides only
the reason it answered (that authorization request, or that Run's decision) until
the projection drops it or the Run leaves review, while other reasons and their
Needs action stay; a work whose Runs and reasons continue on later pages
(`runs_next_cursor`) keeps the server's Needs action in For me and the directory
even when every listed reason was answered, because a reason not read here (another
approval) may still need the person. A confirmed stop stays **Stopping…** until the
Run is shown cancelling or ended. `useRunActions` ties each hint to its request
scope: a scope discarded or aborted while the command or its reread is out (the
controls now serve another Run or Space, an account change, unmount) ends the hint
at once, and a late reread can no longer confirm it; while the scope is current an
accepted command confirms its hint even when the reread fails. For me and the directory
settle each hint separately because they read different windows. A confirmed hint
whose result never reaches a mounted window ends after 30 s; that bound only ends
the hint and never decides a Run or reason.
Opening a row whose Session has its own authorized work opens that work's
detail (reasons, reading, Mark unread, pending controls). Any other row (never
run, or a Task's conversation) opens `ConversationDetail`: the original
conversation at full height in its source Space (`SessionConversation`: Room
surface, or ChatPanel with the direct chat's Agent), its own reading reports,
Open full conversation, links to the Tasks speaking there, and Results, with no
reading state of its own to mark unread. It reverifies access itself through
`GET /me/agent-attention/conversation` on open, on explicit Refresh, on every
attention revision change and on every live invalidation of its Project
(`useProjectLiveRefresh` in the conversation's source Space; the
`project_members` trigger sends one for a role change). A Project role change
such as editor to viewer leaves the attention projection unchanged, so the
Project stream, not an attention revision, is what carries it. A stream that
ended in a refusal reconnects once access is restored. Its Room/Agent read repeats with it, so a
withdrawn write permission removes the composer (the shared surface remounts on
that change) and an unchanged result keeps the mounted conversation and its
draft. A refusal from either read (moved, archived, another Space, Room access
lost) removes the conversation, reasons, title, links and Results; a later
successful check from a manual Refresh remounts it. Only reasons owned by Runs
in this conversation are shown, each once: its questions (the first is brought
into view, Go to question repeats it) and its Run decisions/authorizations as
the canonical `ConversationRunControls` cards (Go to decision). Another
conversation's questions and the same Task's other Runs never appear here;
viewing a message never hides a reason. A direct chat with no Agent says so and
links to its Sessions page instead of inventing a recipient.

**Status delivery.** When a work detail opens with an authorized
`awaiting_answer` reason in its displayed conversation, the transcript scrolls
the question's own message (`data-message-id`, outlined) into view once it is
displayed; **Go to question** repeats this, and a question outside the loaded
messages says so. **Go to decision** scrolls to the existing decision card. Tasks and Proposals keep their
header links to their owning pages. Locating writes no reading state.

**Outputs drawer.** There is no permanent right column. The detail header's
**Outputs and options** opens a drawer (shared `Dialog`; full screen on phones, right side
from `md`) listing current Runs (superseded retries excluded) in the server's
stable newest-first order, five per server page: a work detail reads
`/me/agent-attention/item/results`, a directory conversation reads
`/me/agent-attention/conversation`, so a Task's Runs in that conversation are
included and its Runs elsewhere are not. Each entry shows its Agent and time,
saved files (`WorkOutputs`), workspace changes and verification through the
existing `WorkspaceChangesCard`, plugin data consents and reuse options; an entry
that left nothing is hidden unless it is the current work: the newest Run the
conversation itself started, found past a page of delegated helpers if needed. Show earlier outputs continues the server cursor (one request at
a time) and appends without reordering. Only an authorized empty result says
the work left no files or code changes: a refused or failed read says so (with Retry when it may succeed)
instead of appearing empty. Nothing is synthesized from list summaries.
Summary-only work has no drawer.

`useAgentWorkList` subscribes to the authenticated Shell's `AttentionStore`.
The personal window comes from the user stream; mounted filters/history/cursor
windows are reauthorized with the existing list endpoint by that same store.
Explicit refresh and completed user actions also request that store. It uses
server groups/counts/cursors
and isolates request generations; the page owns no polling loop or stream. List
reading-state reconciliation accepts a mutation response only for the same source
revision (including Run attempt) and a strictly later state version, so a delayed
response cannot mark a newly arrived result read, undo a later manual unread,
or replace a cursor-derived read projection at the same stored version.
Confirmed conversation view receipts update matching message revisions in the
mounted lists immediately. Remaining unread subjects and uninspected child
pages keep their unread indication. An older list or stream window cannot
undo a newer reading version for the same subject and revision.
An explicit Agent Work conversation open also gives immediate row feedback:
the badge is suppressed for that open while its known unread revisions are
unchanged and at least one is an unread message. A load or report failure, an
unseen unread subject, or a new unread revision restores the badge. Paginated
subjects keep their unread indication. This feedback does not write read
state or change the server's unread total.
List refresh rereads the number of already loaded pages using fresh server cursors,
then replaces the list window only after every page succeeds. It keeps existing
content, row identities within a group and the selected detail while loading.
Filtered windows are discarded when their last listener unmounts, so changing
filters resets those windows. The personal window is retained: only a replacement
stream page received without personal-list listeners resets its pagination to the
first page. Without such a frame its loaded pages survive and are reread on remount
with fresh cursors. Switching to a filtered/history view removes personal-list
listeners, so returning to unfiltered personal work after a replacement frame
requires Load more again. This is expected window behavior, not loss of server
work or a change to global reminder eligibility. A shorter server collection can shrink it. Offline events and failed
list reads retain the mounted detail, composer draft and focus with an explicit
stale/error label. A denied list read removes that detail and clears selection;
recovered access requires another explicit open. Its own denied (403/404) reads,
on open or after content loaded, also remove protected content: the item,
loaded child pages, expanded Runs and header actions; the header shows the
generic Work detail title, never the list snapshot's title, and keeps it through
later offline or server failures until an authorized item read succeeds. Online recovery rereads the list without
reopening the detail or confirming a new source revision. Empty, denied, failed and offline states have distinct copy.
Run summaries now include optional bounded Agent display name (full access only),
immutable Run runtime key and start time. Older payloads without these fields
remain valid. The list computes only presentation duration against server as_of,
never work classification; `formatWorkDuration` uses the existing locale-aware
number formatter for seconds, minutes or hours, with at most one fractional
digit for minutes/hours. A truncated member window labels duration as partial,
and unknown times/runtime are labelled as unreported.
List rows use the Project name when the viewer can read the Project and a
generic label otherwise. Space names reuse
the user's loaded membership list. A compact activity line identifies running
and waiting Agents from the loaded Runs, excluding superseded retries. Each
status shows up to one name and a count for any other Agents in that status.
Participation history and resource reasons remain available in detail.
Delegated results have no entry of their own. The owning Run supplies
the unread result and completion alert after its delegation results settle and
its own conversation reply is delivered. In a Room, any open handoff or pending
completion Job in the same user's turn delays completion. When a handoff creates
a continuation, the last continuation's reply owns completion for that turn.
An open request for a human decision can still appear while the turn is running.

`WorkDetail` reauthorizes the typed identity on open/refresh and pages child
members with the server cursor. Integration status queries look up batches by the selected
workspaces and contributing Runs by ID before evaluating full-body access. Read
receipt admission and reconciliation load the same authorized subjects and
revisions, omitting the display-only activity ordering and integration badge. Reasons, Proposal links and the Task-merge
acknowledgement use the reasons of every loaded page (first page then appended
pages, each exact reason once), so a later page's pending Proposals appear once
their Runs are loaded; the list row keeps its first-page reasons. A collapsed
child reads no Turn and acknowledges no result. `WorkConversation` uses ConversationSurface for Room Sessions (with
execution preflight only for writers), and the existing ChatPanel for direct
Sessions. Source Space flows through ConversationScope, including nested requests,
links, composer and Run controls. A Room reader gets the shared transcript in
readOnly mode, with no composer, Proposal decisions or discussion mutations.
No read initializes a Session or execution context. The actual Room manager / direct
Agent is labelled above the surface, with a complete source-Space conversation link.

Without a reply Session, the current result uses `WorkRun`'s bounded
canonical Turn read and ConversationRunControls. These controls
continue to use `useRunActions`. The workbench passes source membership and user
identity as UI eligibility filters: Run stop/abandon/supervisor resume require owner
or instructor standing; policy-gate resume also checks the recorded risk against
membership, using the shared `POLICY_APPROVER_MAX_RISK` values from protocol;
missing/invalid risk and insufficient approval authority have distinct reasons.
Authorization decisions require a Space owner. Shared Room retry omits its
callback only for readOnly surfaces and delegated Runs, independently of Run
owner/instructor standing or Project writer status. Agent Work sets readOnly to
`!room.viewer_can_write` for its own embedded surface; original Room page and
sidecar callers keep their existing defaults. The server retry path checks
visibility and the original persisted input, not Project write authority. Run standing reasons appear only on active Runs,
not during loading or beside completed results. Shared control copy belongs to
`conversation_ui.run`. The server reauthorizes
all commands. Task and Proposal lifecycle review links go to their owning pages;
there is no synthetic Run message sender. Summary access never mounts Turn bodies.

`useWorkReading` confirms only successfully rendered primary or expanded Run
results/decisions and authorization reasons, or Task/merge state actually
displayed; message views are the embedded surface's own report through
`useAttentionViewing`, and the hook merely remembers which messages this open
showed so a manual unread targets them. It sends the source revision and
state_version, never a work-wide read. Each explicit open freezes its reading
revisions; an item refresh cannot acknowledge a newer version while the preserved
transcript may still show an older body. Newly paged subject identities extend
that snapshot; changed revisions require another explicit open. Manual unread
pauses the current open and the conversation surfaces mounted under it
(`AttentionViewingGroup`); other surfaces showing the same Session keep reporting
what they display. It waits for every already-issued report of that Session, and uses only their returned versions for the same frozen source revision.
Reports already issued by an earlier open of that Session remain tracked until
settled, so closing and immediately reopening cannot leave an older read racing
the new manual decision.
Pending view timers, unsent batches and display/visibility changes cannot issue
another report during this decision. A failure of a report it awaited stops the
manual decision; an earlier, already settled failure does not; reopening the detail starts a new reporting lifetime. Account disposal
aborts reports and cannot continue with an unread write. An explicit unread
also accepts a newer reading version already confirmed by an item refresh for
the same frozen source revision, including conversation view reports; automatic
confirmation does not inherit it. An unconfirmed race or a different source
revision still conflicts. Successful manual unread returns to current
work with only the history time window cleared (group/Space/Project/scope retained).
A 409 preserves current from the server, refreshes the item and pauses
automatic confirmation until a new explicit open. Undisplayed child subjects and
Proposal bodies represented only by links remain unacknowledged. A failed content
read does not confirm its subject. Detail unmount cancels its scoped operations.
There is no browser cache of conversation content in this module.

Arrow keys move focus through the active view's rows (directory level toggles
included); native Enter opens or expands the focused item; R focuses the
reply editor, U marks the open work unread, and Escape returns: on a phone to
the list, on a desktop focus moves to the opened row (showing a hidden list)
while the detail, its draft and scroll stay open. Inputs, textareas,
selects, popup triggers (`aria-haspopup`) and editable content retain their keys. Page shortcuts ignore already
handled events, targets outside the page DOM (including React portals), and
dialog/menu/listbox/option/menuitem ancestors. Below `md` (`useNarrowViewport`,
`(width < 48rem)`, the exact complement of Tailwind's `md`, so JS and CSS switch
at the same width) the mounted list is hidden while detail is open. Opening there
moves focus to the detail's Back control, and Escape also returns when focus has
fallen to the document body. Group headings scroll with rows below `md` so
they do not cover the native scroll indicator. Desktop headings stay sticky.
The phone's Back preserves filters and the list scroll; on every
layout focus returns to the opened row (work key, or Space and Session in the
directory), found again after
refreshes, else to the first row or the Filters toggle. Resizing across `md` or
the 640px detail width can remove or hide the focused control (`useFocusHandoff`):
focus moves to the same action in the new layout, else More actions or Back;
the phone's Back widened past `md` focuses the opened row (or Show list when
the list is hidden). A
link's menu item and its inline button share one action name, so a focused menu
item widened past 640px focuses the same inline link (a single link leaves no menu); a
list row or page-header control hidden by the phone layout hands focus to Back. On initial phone open, pointer and restored selections focus the detail heading; keyboard selection focuses Back.
Focus on controls that survive the switch, such as the composer, is not moved. An open phone detail reuses `useMobileConversation`: Shell chrome yields,
the visual viewport and keyboard inset size the page, and Shell keeps owning the
safe areas. Its single header keeps Back, title and a named More actions menu
(Refresh, Results, Mark unread, conversation/Task/Proposal links); recipient and
authority feedback remain visible above the borderless transcript. The detail
content insets only those notes, so the transcript and composer span the full
width and reach the bottom edge. The U
shortcut needs the desktop Mark unread button, which stays in the header row at
every desktop width. All new copy
uses existing en/zh-CN resources and date/number formatters.

Web tests: `AgentWorkPage.test.tsx` (also the desktop workspace: no desktop
Back, Escape to the opened row, hiding/restoring the list with the draft and
scroll kept and the choice remembered, keyboard resizing within bounds and
Enter; the Project picker reading every page of each Space, same-name Space and
access labels, same-named Spaces labelled alike in the Space filter and Project
choices, exact-id filtering, keyboard choice, Space-change keep/clear
notice, clear and per-Space failure with keyboard Retry returning focus to the
search field and Shift+Tab leaving to Group), `spaceLabels.test.ts`,
`components/ui/searchable-select.test.tsx` (late, reordered and removed options
keeping Enter on the highlighted value, input-method composition keys, Retry
focus, Tab/Shift+Tab from the trigger's place and clearing), `ConversationDirectory.test.tsx`
(directory loading/scope and pure Project reads, dedup counts, verified-prefix
paging including a row moving first, whole-list reads that reread or give up
when the list keeps changing, no-progress and repeated requests, view
switching, question location, Task conversations' own reasons, reverification
with draft, downgrade, refusal and recovery, server-paged results, a slow stale
directory reread after the projection saw the same Run stop, a parallel or
unobserved Run keeping the row running, two response-order counterexamples (A
ending while a late directory read names B; a send receipt naming A and B with
only A seen ended, in both views), unreadable Run ids keeping the directory
answer, a decision on a work with later pages keeping Needs action in both views,
a stop whose scope changes during a slow reread, and command hints for slow,
failed, concurrent, unmounted and same-id cross-Space sends, decisions and stops),
`SharedConversation.test.tsx` (the Room send's hint through the real surface, and
an accepted send whose reread fails),
`src/__tests__/assistant-chat.test.tsx` (the direct send's hint) and
`agentAttentionApi.test.ts` under `apps/web/src/modules/agent_work/`, plus
`apps/web/src/__tests__/navigation.test.ts`. Browser/theme/real-host acceptance is
separate from these deterministic tests; the Agent Work cases in
`apps/web/src/__tests__/conversation-layout.browser.mjs` cover phone/desktop
layout, the shared desktop frame (one border, a 1px divider touching both panes,
no desktop Back), dragging and keyboard-resizing the divider, a 900px window
clamping the list while keeping the detail's minimum and 1280px restoring the
chosen width, hiding and restoring the list with the draft, list row and
transcript message at the top kept, the width remembered after reload, the
Project picker (complete paging, same-name labels, keyboard choice, exact-id
request, Space-change notice) at 1280px and on a 390px phone (Escape returning
focus to the Project trigger), an 820px two-column frame, an 820px window with
the Global Rail expanded entered from the rail (one pane with Back and focus on
it after a keyboard open, collapsing and re-expanding the rail with the draft
and hidden-list choice kept, Back returning focus to the opened row, then the
Project picker by keyboard: Retry and focus back in the search field, the
highlighted active descendant, Tab and Shift+Tab leaving without losing focus, a
composing Enter choosing nothing, the chosen option scrolled into view on
reopening, Escape and clear returning focus to the trigger), the `md` edge and resizing across it, keyboard focus handoff and return
with list scroll, focus handoff across `md` and the 640px header in both
directions, Since selection and Escape returning focus to the Since trigger, the Since calendar at phone, short and narrow-column sizes,
the crowded detail header and the localized tab bar, and the For me / All
conversations views (lazy directory levels read without enrolling, distinct
counts, a never-run conversation, a Task's conversation with only its own
question and Task Run, question location and both results-drawer states) across
themes, locales and 390/1280px, and a held Room send marking only its own For me
and directory rows beside the open detail at 1280px, then clearing on failure
with the draft kept (on a phone the list is hidden while the detail is open, so
the phone check covers the destination and the cleared row after Back), and a
crowded row (long title, Submitting decision…, Needs action, Unread and running
together) in the narrowest desktop list column (820px) beside a held approval
and on a 390px phone in both views: the title keeps a readable width, statuses
wrap under it as one group (`RowHeading`), the running indicator stays with the
last status, and nothing overflows. On a phone a pending hint cannot appear
beside the list (it ends with its surface), so the phone checks the crowded
server state. The capacity limitation above also applies to this workbench.


## Global aggregation and delivery

`streaming/agentAttentionStream.ts` owns authenticated
`GET /api/v1/me/agent-attention/stream`. `agentAttention/snapshot.ts` reuses the
canonical facts, projection and retention query, including old active work and
subjects beyond the 50-work / 100-child display windows. `pageWithSignals` adds
complete unread-work counts and eligible keys to the internal query result;
list DTOs remain unchanged. Its announceable signals are derived from every
authorized work regardless of the retention window, each flagged with the work's
current `mine`. `/snapshot` returns the same authorized aggregate as
one silent JSON frame for connection failure recovery. Neither endpoint uses
active Space as authority or exposes message bodies.

A connection emits a silent `attention.snapshot`, then waits 2,000 ms **after each
read and frame write, including any drain wait**, before rereading. Identity, membership and source visibility are
rechecked. A matching source-revision vector permits reuse only within the retention and proposal-expiry
window and while current host workspace waits match. Complete group/unread counts accompany every live frame. Changed data
sends `attention.invalidation`; only a changed personal display window (items or
cursor, excluding as_of/count churn) carries a replacement page. Snapshot/resync
always include it; unchanged data sends `attention.heartbeat` without a page. More than 100 new notices produces a silent `attention.resync`.
Revoked sources disappear on replacement; denied account identity closes with
`attention.denied`. Server shutdown stops polling and lets an already-started
snapshot finish before ending the stream.
A false `write` result is backpressure: the writer awaits drain before another
read/write, keeping at most one pending frame. Abort cancels drain/timer waits.
Post-hijack read/write failures are logged and end the response without escaping
the handler. The immutable reading baseline is initialized once per connection,
not with an INSERT on each reread. No client means no scan, Scheduler, Job or
independent event log. `seq` is per connection,
never a global business cursor. Retention expiry participates in the version.
A cache miss can still require the full build described above. The two-second
pause specifies the reread interval.

`core/Shell.tsx` mounts `AgentAttentionProvider` for the authenticated account.
It owns the personal collection, mounted filter windows, reconnection and request
generations. Filters cannot change global personal reminder eligibility. A failed
connection tries a silent authorized snapshot, marks freshness, then retries
with capped exponential backoff (5 s doubling to 60 s, equal jitter), reset by
the next applied live frame; online reconnects, while becoming visible reconnects only when
freshness is not live. Live foreground returns retain the connection. Offline keeps mounted content and
drafts. Reconnect snapshots also reread mounted filters. Ordinary invalidations
coalesce filtered/multi-page list rereads to at most one start per 5 seconds;
explicit refresh and reconciliation bypass that throttle. This is demand-driven,
not a polling timer; disposal cancels deferred reads. When no list listener is
mounted, a replacement personal stream page discards prior pagination, cancels
deferred/in-flight list reads and resets the window to one page. Late list
responses cannot replace that page. If a multipage personal window survives
without a replacement frame, remounting the list rereads its loaded pages with
fresh cursors. Count-only frames still
update the default window's group totals immediately. Denial clears protected
windows/counters; logout/account replacement aborts connections and requests and
disposes content, native notifications and audio. Late callbacks cannot refill the
previous account. The client reuses the existing SSE reader, now including
multiline `data:` frames.

A notice is a content-free identity of the exact source revision (subject kind,
id and revision), plus the current `work_key` it belongs to. Its key excludes the
work identity and the mutable answer/decision/finished/failed classification:
answering a question without changing its source revision cannot announce that
same message again as finished, and a work changing identity (Task link, archived
Session fallback) or becoming the viewer's keeps its keys. A new source revision
still has a new identity. A frame announces only keys absent from the previous
read whose work is currently `mine`; because keys exist independently of the
retention window, old work re-entering the personal window (new activity, a
newly blocked Task, a manual unread from History) announces only its genuinely
new revisions. Classification
comes from owning facts. Answers/decisions require
the projected personal responsible user; ordinary chat completion uses the
shared Turn state. Initial/reconnect/resync reconciliation is silent. A manual
unread restores server reading state without manufacturing a new event. Delivery
never writes read state. Active WorkDetail invalidations reauthorize content
without replacing its open lifetime, draft or frozen acknowledgement revision.
It replays already loaded child pages with fresh cursors, retaining the prior
window until the complete refresh succeeds. Unchanged item/child data keeps its
object references, so unrelated invalidations do not reread WorkConversation or
WorkRun content or remove focused children. Changed work still refreshes.
An explicit (page) refresh also retries nested content reads when its summary is
unchanged, and a successful Run read clears the earlier transient read error.
ConversationSurface and ChatPanel report displayed messages through optional
`useAttentionViewing`; outside the provider it is inert. Displayed/read state and
reminder delivery are separate: an open panel does not prove the person noticed
a new result, so new revisions still alert even when a view report beats the
aggregate stream poll. Initial/reconnect/resync snapshots remain silent, and
reading changes alone do not manufacture a new revision.

`attentionDelivery.ts` uses a per-user Web Lock for one same-origin sound/system
sender and BroadcastChannel for opaque delivered/toasted revision identities
and the person's sound/desktop on/off choice only. Each tab retains its own
authorized aggregate stream; no content, permission grant or active-view hints
are broadcast. A held lock is released on account
disposal/tab exit and the queued tab takes over.
Delivered identities are browser memory, bounded to
2,000, and are not persisted business facts. After a visible toast is shown,
the tab broadcasts `{ type: 'toasted', key }` (revision identity only). Other
same-account tabs remove that pending identity and remember it in their bounded
toastSeen set; receiving it suppresses later foreground replay and delivery in
another visible tab. This is separate from sound/system `delivered` identities.
Two visible windows receiving the same frame almost simultaneously can both show
a toast before either broadcast arrives: cross-tab toast deduplication is best
effort, not an atomic guarantee. The Web Lock remains for sound/system delivery;
a visible follower can still show a toast while its leader is hidden.
Hidden tabs do not record a local toast as shown; up to 100 new identities wait
in account-local memory until becoming visible. Before flushing, the provider
skips a work marked `unread=false` only when its authorized window has one page and no loading, error,
pending invalidation timer or dirty reread. An unsettled/multipage personal window
means unknown and cannot be overridden by a filtered window's read value. This is
intentionally conservative even after a multipage refresh finishes: a foreground
tab may show a pending reminder for work already read elsewhere rather than risk
silently consuming a genuinely new reminder. Otherwise
the personal item's state takes precedence; if absent, only mounted, settled
single-page filtered windows can establish read status. Missing/unknown work
keeps its reminder. This filter uses work-level `unread`, not the notice's specific
subject: opaque notice keys cannot identify that subject. An older pending notice
can consequently accompany a newer unread subject on the same work. No read
state is broadcast or written by this filter.
Already open objects still receive new-revision alerts. Reconciliation/denial/account
disposal clears pending identities. They contain no message text and never change
reading state. An enabled background desktop/sound alert and a later in-app toast
are deliberately separate channels; `delivered` alone does not consume the toast,
while another tab's `toasted` does. Without browser coordination (including absent
BroadcastChannel or rejected channel creation), only single-tab in-app deduplication
is available; sound/system delivery is disabled with explanatory copy. No
localStorage lock or cross-device guarantee is claimed.

Sound and desktop switches default off for each login. An explicit choice in
the delivery tab is broadcast to same-account tabs and kept in
`rainver:agent-attention-alerts:<user>` localStorage, which logout residue
cleanup removes; followers display it but cannot change it. When the lock passes
to another tab, that tab delivers desktop alerts while `Notification.permission`
is `granted`, and arms sound on its next click or key press (browsers require a
gesture before AudioContext plays), showing that it is waiting. Only an explicit
toggle asks Notification permission. Rejection or a failed alert shows a separate
delivery-limited badge; it is not a data-freshness state and never triggers a
reconnect. Rejection cannot block lists/badges. Notifications use generic
localized categories and a link to Agent Work, never message text. Account cleanup
closes them. Background throttling/browser notification behavior remains best
effort; closing the webpage stops delivery. Native-browser behavior, multi-tab
handoff and the enabled sound/desktop paths require real-device verification.
This includes loading more personal work, leaving the workbench, then returning
from a background tab after a new result: the in-app reminder must still appear once.

Tests: `agentAttentionStream.test.ts` exercises frame deltas/lifecycle;
`agentAttentionSnapshotDb.test.ts` uses real PostgreSQL, including HTTP snapshot,
live SSE membership revocation and complete-candidate cost. Web Provider,
coordination and API tests live under `apps/web/src/modules/agent_work/`;
`src/__tests__/shell.test.tsx` protects one stream across navigation and rail counts.


## Manual acceptance (user-run; no results implied)

On 2026-10-22 the user confirmed acceptance of the scenarios available in their
current usage; remaining scenarios are observed during continued use. The
implementation plan and temporary ledger are retired. The checklist below is
retained for future verification, not a claim that every scenario was executed.
The subsequent reading-sync, open-work alert and title-visibility fixes have
automated regression evidence; their deployment and live-session verification
are separate from that acceptance statement.

Automation does not establish browser/native-runtime behavior. Use desktop and
narrow widths, English/Chinese, light/dark themes, long titles, keyboard/scroll,
reordering during input and failed/denied reads. Keep supplied reference images
and private documents outside the repository. In a real Project with three
Agents exercise normal completion, question/reply/re-execution, an eligible
approval and a genuine paused decision, resource recovery and delegation.
Record intervention-to-notice latency, page switches and repeated/stale reminders;
compare the same tasks through existing paths before claiming efficiency gains.

1. With at least 50 personal works, keep the stream open for minutes; observe
   snapshot/heartbeat/invalidation across large frames without repeated reconnects.
2. A hidden leader and visible follower must deliver a visible toast; a single
   background tab must retain its arrival until foreground, keeping a live stream.
3. Load more detail children and focus one; unrelated/self invalidations and
   concurrent paging preserve children/focus and update changed work. Keep drafts
   offline.
4. Check actual workspace/predecessor/dependency waits recover by their owning
   mechanism when the condition clears, without an approval or duplicate send.
5. Inspect frame size, coalesced filtered rereads and query latency under real
   history/membership load; fixture measurements are not a capacity promise.
6. Across Home/other pages/workbench and narrow-screen return, preserve correct
   counts, filters, selection and drafts. A Project filter cannot silence another
   Project's personal reminder; reconnect snapshots do not announce old results.
7. Check missing Web Locks/BroadcastChannel degradation, explicit enablement,
   refusal/revocation of sound/desktop permissions, background throttling and sender
   exit/handoff. Background desktop and later in-app toasts are separate channels.
8. Logout/account replacement clears prior content/pending identities; late callbacks
   do not refill. Revoked Room/Space/Run access removes previews/actions and hidden
   children. Leave the default notification policy unchanged pending device results.
9. Two tabs show one toast after the first tab's toasted identity arrives; switching
   tabs/repeated frames do not replay it. Check side-by-side windows and document
   the best-effort near-simultaneous arrival race, not an atomic guarantee.
10. Read work in A; after B receives a settled single-page authorized read state,
    foregrounding B does not replay it. No filter writes reading state or assumes
    out-of-window work read. Multipage/unstable windows intentionally retain reminders.
11. Load more personal work, leave the workbench, background the tab and wait for a
    new result. Foreground still shows one in-app reminder; returning uses the
    current window. A mounted multipage pending refresh must not swallow it either.
12. Load more personal work, switch to a filtered view and receive a replacement
    personal page. Returning to unfiltered personal work shows the first page;
    Load more restores further pages. Global counts/reminders still cover the
    complete authorized personal collection.

## Integration verification commands

Run from the named package, with Node 24. Persistent tests use shared real
PostgreSQL; unavailable tests are reported skipped, never replaced by a fake DB.
The server suites protect source/ACL/causality/read CAS and canonical streams;
protocol tests protect contracts; web suites protect real store/Provider delivery,
workbench reading/lifetimes and shared conversation consumers. Browser APIs and
network boundaries use controlled fakes, not a replacement aggregate implementation.

```bash
# server/
pnpm exec vitest run test/agentAttention*
pnpm exec vitest run test/frontendSupport.test.ts test/turnStream.test.ts test/turnStreamFrames.test.ts
pnpm exec vitest run test/authorizationRequestService.test.ts test/acpVendorQuestion.test.ts
pnpm exec vitest run test/agentGroupsLifecycleProjector.test.ts test/roomsDb
pnpm exec vitest run test/agentGuides.test.ts
pnpm run typecheck

# packages/protocol/
pnpm run typecheck
pnpm test

# apps/web/
pnpm exec vitest run src/modules/agent_work
pnpm exec vitest run src/__tests__/shell.test.tsx
pnpm exec vitest run src/core
pnpm exec vitest run src/__tests__/navigation.test.ts
pnpm exec vitest run src/modules/agent_groups/__tests__/AgentGroupsPage.test.tsx src/__tests__/assistant-chat.test.tsx
pnpm exec vitest run src/modules/conversation/ConversationRunControls.test.tsx
pnpm exec vitest run src/modules/conversation/__tests__/ConversationTurn.test.tsx
pnpm exec vitest run src/modules/runs
pnpm exec vitest run src/modules/projects/__tests__/ProjectChatSidecar.test.tsx
pnpm run typecheck
pnpm run build

# repository root
git diff --check
```


`agentAttentionInvalidationDb.test.ts` inspects the base tables and expressions in the production
fact queries' PostgreSQL plans, including workspace-contributor and Room authorization subqueries.
A new dependency must participate in the transactional triggers. Relevant membership, roster and
source changes invalidate the vector across server processes. The session is authenticated on each
stream poll; proposal expiry, the 24-hour retention boundary and live Host waits are checked separately.
