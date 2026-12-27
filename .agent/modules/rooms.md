# Module: Rooms

The personal [WeChat connector](notifications.md#personal-and-project-conversations-over-wechat)
can enqueue ordinary direct text for an existing initialized conversation under
the bound person's identity. The Room queue rechecks standing when publishing.
The bridge reads only the final completion attached to that released input's
original Run and applies its separate reply-dispatch checks.

## Status
**IMPLEMENTED** — schema, service, and API routes live in `server/src/modules/rooms/`.

## Purpose
A Room is a persistent, project-bound, multi-party collaboration container: a
human and agent roster plus multiple durable conversations. It is the
frontend-facing surface for dispatching work to agents from inside a
conversation.

Rooms are an explicit Project entry beside **Agents**
([ADR 0018](../decisions/0018-room-as-visibility-boundary.md) decision 2).
`/projects/:projectId/rooms` is the Rooms index; `?room=` is one
Room's conversation list or, with `view=members`, its members; and
`?room=&conversation=` (or `new=1`) is one conversation. There is no
cross-Project Rooms index. The Project's Agent list is a separate relation
(`project_agent_links`, see [PROJECTS](../architecture/PROJECTS.md#project-agents)):
a Project Agent is not a Room member until it is added to a Room. There is no
Project Chat surface and no hardcoded default-Assistant chat entry.

A Room does not create a new orchestration mechanism. Every message opens one
`agent_run_group` as one collaboration task (see `modules/agents.md` and
`architecture/EXECUTION_MODEL.md`); `agent_run_groups` keeps its "one
collaboration task" semantics unchanged. `/agent-groups` remains the backend
task/audit authority, not a second conversation UI.

## Owns
- `rooms`, `room_user_members`, `room_agent_members` schema (`server/src/db/schema/rooms.ts`)
- Room-only specialist grants and invitation/approval snapshots
  (`room_agent_access_grants`, `room_user_invitations`,
  `room_invitation_agent_approvals`)
- Historical preset/Room-creation replay tables (`room_agent_preset_idempotencies`,
  `room_creation_idempotencies`), no longer written: those URLs are operation-core
  adapters and the scoped core key replays them
- Room commands' core registrations (`server/src/modules/rooms/operations.ts`); see
  SYSTEM_ACTIONS "Agent and Room commands"
- Discussions and the per-conversation message queue (`room_discussions`,
  `room_queued_messages`, `server/src/db/schema/roomDiscussions.ts`)
- The description of how a person's message text was entered
  (`room_message_text_origins`, same schema file; `rooms/messageTextOrigin.ts`,
  see "Message text origin"), and the predicate of the messages the personal
  Assistant's model may be given (`rooms/modelTranscript.ts`)
- `RoomService` — room/conversation creation, membership, message dispatch (`server/src/modules/rooms/service.ts`)
- Thread references — content picked from another thread or an imported
  session, copied once with provenance and a disclosure gate
  (`server/src/modules/rooms/threadReferences.ts` resolves and gates;
  `server/src/modules/rooms/referenceService.ts` prepares before the
  transaction and copies inside it; the endpoint stays on `RoomService`)
- Room send reads the published Project brief and shared attention for the Agent.
  A read that fails or takes over a second is left out and named in the instruction's
  `project_context_failures`; the message is still sent.
  The full Overview additionally reads active operations and folder availability for its page.
- `RoomConversationTitleService` — immediate zero-cost first-message titles plus an
  asynchronous low-token `room_conversation_title` provider-task refinement;
  the sending user's eligible default Provider is the fallback, and a Space
  task policy can route this work to a free or cheaper chat model
- Room API routes under `/api/v1/rooms/*`
- Shared Room UI (`apps/web/src/modules/agent_groups/AgentGroupsPage.tsx`) at
  `/projects/:projectId/rooms`, inside the persistent Project Shell
- One conversation component
  (`apps/web/src/modules/conversation/ConversationSurface.tsx`):
  messages, paging, sending, turn streaming, polling, scroll-follow and
  inline Proposal cards with continuation. The full Room page renders it as
  `variant="full"` (adds run settings and per-agent backends) and the
  Project chat sidecar (`projects/sidecar/ProjectChatSidecar.tsx`) as
  `variant="panel"` with focus refs. There is no second conversation
  implementation; a behaviour a conversation needs is added there once.

  What a *turn* looks like is not this component's: it renders each one
  through `modules/conversation/ConversationTurn`, the single renderer the
  Agent chat panel also uses, so a turn looks the same wherever it is read.
  (The notebook panel shares the frame and the message, `ConversationView` and
  `ConversationEntryView`, but has no Run behind its replies and so never
  passes a turn.) The Room owns audience
  and membership; the Conversation module owns transcript, composer,
  execution preflight, and turn rendering. See
  [`architecture/CONVERSATION.md`](../architecture/CONVERSATION.md).

  Per-Agent ACP model/mode options also have one implementation there. A
  single configurable Agent stays inline for speed; a multi-Agent Room shows
  one **Agent settings** entry and a labelled row per configurable Agent in its
  dialog, in both full and sidecar variants.

  Discussions render in that same component: consecutive messages sharing a
  `discussion_id` receive a thin rail and topic/round marker; interruptions
  break the rail, later stretches say "Discussion continues", and replies
  never auto-collapse. The newest stretch has Stop / extend controls and
  notices render as cards. While one is active, both full Room and sidecar
  composers choose "Current discussion" or "Ordinary message"; the full Room
  variant also has an "Open a discussion" dialog. The client
  calls `roomsApi.openDiscussion` / `discussions` / `discussion` /
  `stopDiscussion` / `extendDiscussion` (`apps/web/src/api/client.ts`) and
  watches the detail's wave Run ids, including later rounds dispatched by
  hidden messages; see the Rendering section of `architecture/CONVERSATION.md`.
  Stop and extend acknowledge the command before refreshing discussion details
  and the transcript. A failed refresh reports that the change was applied.
  The transcript reads referenced discussions by ID when the recent list omits them.

Cross-Project specialist use grants remain valid only while the issuing current
Agent owner is an active Space/Room member and can read and write this Project.
Room departure revokes their issued grants in the same Room transaction; Project
removal or writer demotion revokes them under the Project audience fence before
Room/grant locks. Rejoining does not revive revoked consent. The Room Members
**Authorize members** entry follows Project write authority plus active Room
membership and Agent ownership, including an ordinary writing Room member.
A `room_only` Project Agent without a visible Room opens the Rooms index.

## Navigation And Ordering

- Opening the Rooms route without a selection shows the Rooms index
  (`GET /api/v1/projects/:projectId/rooms`, `RoomsIndex.tsx`): the default
  (mainline) Room first, then the viewer's limited Rooms, each with its name,
  who can see it, people and Agent counts, the count and last activity of
  active conversations visible to the viewer, and **Open** / **Members**
  actions; below it, recent
  conversations and a link to the cross-Room conversation list with imported
  CLI history (`/projects/:projectId/conversations`). Reading the index enrols
  the viewer in the mainline. It lists only Rooms the viewer is an active
  member of and returns no count of others (ADR 0018 decision 3).
- Opening a Room (`?room=`) shows its conversation list, newest first, with a
  **Conversations | Members** switch and **New conversation**. It never
  selects a conversation on the person's behalf; `?room=&conversation=` deep
  links still open that conversation directly, and `new=1` opens an
  unstarted draft. Each entry of the browser's history is its own draft even
  at the same address: the page keeps the draft's identity in the entry's
  history state (`roomDraft`), which its in-place address changes keep, so
  going back or forward reaches that entry's draft and no other's. **New
  conversation** on the unstarted draft already open keeps it; elsewhere it
  opens a new draft entry.
- `New Room` sits on the index for a viewer who can write the Project.
  Opening one is a dialog, not a form on the page: it asks who
  can see the Room, because the audience is what a Room is
  ([ADR 0018](../decisions/0018-room-as-visibility-boundary.md)). One dialog
  serves both this page and the Project conversation list, and its candidates
  are the Project's **readers** — `inviteUser` refuses anyone who cannot read
  the Project, so a Space-wide list offers people the server rejects. The new
  Room opens on its (empty) conversation list.
- A conversation names its Room, its audience and its roster size, links
  back to that Room's conversation list and Members, and states that who
  answers is chosen per message in the composer and never changes who can
  see. The two-line heading keeps the title and audience visible. The desktop
  details popover and the mobile Room drawer show the full title and scope,
  explain the recipient choice and host Notes links for active conversations.
  The Room list and roster are not in the conversation rail.
- Conversation lists are ordered by their latest visible transcript message time
  descending, falling back to creation time for empty conversations, then id.
  Title refinement does not affect this order. The Project sidecar picker and
  Room list poll metadata after five seconds. The first page can send `known_revision`; the server applies the current Room and conversation audience checks and compares a viewer-specific revision of visible rows. A warm poll reads indexed
  generations for the Room, its Space, and its relevant conversation and Run-group activity buckets
  in the same read snapshot as the Room access check. Committed direct writes and truncations
  invalidate the internal generations. The visible revision stays the same when only hidden
  content changes. A transaction can reuse a stamp from its own time or earlier.
  Recycle-bin stamps also expire at the first visible purge deadline.
  The revision is scoped to the viewer, Room, lifecycle list and page size.
  An unchanged first page skips the remaining pages. A changed multipage list publishes
  only after every page reports the same visible revision. One reader (`readRoomConversations`) does this
  for the background refresh and the Room page's own first load alike: a page at another revision restarts
  the read once without a known revision, and pages of two revisions are never spliced into one list. Each
  background read reports one of three outcomes
  (`useRoomConversationRefresh`): `complete` (the whole list at one revision, with when it was requested),
  `incomplete` (the pages disagreed on two consecutive attempts — no list, never an empty one, with when the
  last attempt was requested; the next read starts over) or `unchanged` (the last complete list still stands:
  it carries that list exactly as the server returned it for the revision, never one merged with other reads,
  and when this read was requested). A read told `unchanged` without holding that list reads again without a
  known revision. The Room page drops nothing on `incomplete`, and applies `unchanged` as the whole list as of
  its own request; the Project sidecar ignores `unchanged` and shows no rows until a complete list arrives. A list its owner disowns (`onRefresh` answers `false`) is not taken as the poll's known revision; the Room page takes every list. Consecutive unchanged reads back off to 30 seconds. Returning to the foreground or saving conversation settings refreshes immediately. Hidden tabs suspend polling. An Agent work change announced by the
  attention stream returns a backed-off poll to its base interval, never below it.
- What a row of the picker, a Room conversation list, Recent conversations or the
  Project conversation list says about activity, unread and needed action is the
  shared [Conversation status](agent-attention.md#conversation-status), pushed
  independently of these list reads. Showing it never marks a reply read. The
  Room list and Rooms index center it vertically in each row. `is_running` on a
  Room conversation only hints that archive and delete will be refused. Recent
  conversations follow the Project update stream for their rows.
- The shared Conversation execution-context control is fully visible while a
  draft still needs confirmation. After a healthy initialization it collapses
  by default in both the full Room and Project sidecar, retaining one disclosure
  row for Host/CLI/cwd inspection and attachment management. A blocked pinned
  Host or runtime opens the control automatically so recovery is never hidden.
- A Rooms index that fails to load says so and offers a retry, never
  creation: every Project is created with its mainline (ADR 0018 decision 4).
  The index displays a Room title matching `Project conversation` after trimming
  and ignoring case as `<Project name> Room`, using the trimmed Project name.
  If that name is missing or blank, it displays `Project Room`
  (`agent_groups/roomTitle.ts`).
- Roster controls follow the authority each one needs, not one flag. Invite,
  remove, transfer and the specialist controls go through the server's
  `withRoomWriter` and are shown only to a Project writer. Every locked Room
  read (`PgRoomRepository.getVisibleRoom(…, true)`, `getVisibleRoom(…, "send")`, `getRoomById(…, true)`,
  `lockRoomForTurn`) first takes the Room's Project `FOR KEY SHARE`
  (`lockRoomProjectKey`): the Project before the Room, as Run claim and an
  Agent's command do (`lockRoomExecutionAuthority`), since a Room write that
  inserts a Project-scoped row (an Agent's Project link, a conversation, a
  frozen audience, a Run) takes that key lock through its foreign key. So the
  roster writers, invitation decision and activation
  (`decideInvitation`, `share_history=false` freezing and the "Shared
  conversation" draft), `createConversationDraft`, send, retry and
  continuation all keep that order; a concurrent cross-Project Agent command
  waits instead of deadlocking (`server/test/pluginProjectBindingDb.test.ts`,
  two connections each). Run claim and dispatch resolve the Room a Run
  executes in with or without a Run Group (`runExecutionPlacement`);
  `checkRunExecutionAuthorization` then requires, for an ordinary or a plugin
  Agent alike, an active Room member inside that conversation's frozen
  audience and an Agent usable there (`roomAgentUseSql`: active in the Room,
  through the person's in-Project content read or a live Room grant). A Room
  grant alone admits a cross-Project caller with or without a Run Group;
  reading the Agent without the Room or the audience never does, and the grant
  never reads the Agent (`server/test/pluginAgentRolesDb.test.ts`). Deciding a
  private-Agent share is the Agent owner's, who may be a reader and is exactly
  who a blocked invitation waits on; claiming a suspended Room is the Project
  owner's or a Space owner/admin's. Folding those two under write authority is
  how a reader gets locked out of a decision only they can make.
- Accepting one proposed Inquiry question continues only that accepted
  question. The continuation reports pending siblings from the original batch
  and is not allowed to create rewritten copies of them. Superseded duplicate
  Proposal cards remain visible, non-interactive audit data labelled as merged;
  they must not disappear after live-status reconciliation.

## Key Model

```
Room:
  id, space_id, project_id, project_folder_id (optional)
  created_by_user_id, title, status (active|archived), roster_revision

RoomUserMember:
  id, space_id, room_id, user_id, role (owner|member), status (active|removed)

RoomAgentMember:
  id, space_id, room_id, agent_id, role (manager|member), status (active|removed)
  # exactly one active manager per Room (partial unique index)
  # manager is the hidden Project Assistant; specialists are added later

sessions (Room-backed conversation):
  room_id, project_id set; user_id, agent_id NULL
  # ck_sessions_conversation_owner enforces this split against the
  # user-owned chat-session shape on the same table

messages (Room conversation message):
  sender_agent_id — set when the sender is an agent, alongside the existing
  user_id for a human sender

Room conversation summaries:

- There is no automatic rolling summary and no summary job. A vendor CLI
  compacts its own session; the summary Rainver keeps is the one an Agent
  writes when a person asks (`modules/hosts.md`, "Conversation summary and
  restart"), kept as an `agent_handoff` Artifact in the Project. A whole-thread
  reference carries the newest such Artifact (`threadReferences.ts`).
- Runtime Context gives an API-provider Run only the uncaptured recent tail
  (`assembleRoomConversationContext`, 6,000-token floor); the current trigger
  message is never silently truncated. Tokens are the shared character-class
  estimate (`usage/modelCatalog.estimateModelTokens`: a run of ASCII letters,
  and whitespace, a quarter token a character; a run of ASCII letters and
  digits that holds a digit — numbers, hashes, UUIDs, base64 — three
  quarters; other ASCII punctuation half; any other character one), not UTF-8
  bytes. The estimate is an approximate upper bound (CJK can sit slightly
  under).
- Every Room turn closes visibly in the conversation. A terminal execution
  failure produces an Agent message with the sanitized reason, which readers
  word for the person
  ([notices](../architecture/CONVERSATION.md#failure-and-pause-notices)); it is
  not converted into a generic review hold. A genuine authorization pause writes
  a Run-scoped Agent reply explaining what needs approval and where to decide
  it. If approved, the eventual result replaces that pause reply for the same
  Run before the turn is marked complete.
- A `degraded` Room Run with non-empty model output publishes that output as
  the Agent reply and retains the warning status for diagnostics. A failed
  managed tool or auxiliary write must not replace usable conversational text
  with a synthetic `Room task failed` message.
- Room prompts enforce write/report consistency: listing a decomposition in a
  reply does not count as creating Project objects. If an Agent says it split
  work into N Project research questions, it must invoke
  `inquiry.create_thread` once per question — the prompt allows at most three
  in a turn (one when no decomposition was asked for), and the server refuses
  a sixth (`THREAD_FAN_OUT_PER_TURN = 5`) — and
  report the actual created count or any failure in plain language. The
  questions exist immediately; the Agent is told not to ask for confirmation
  per question, because the person sees each one in the Project's updates and
  can archive it in one click.
- Once an accepted Inquiry Thread exists, an explicit user instruction to
  start or continue research is an execution boundary: prompt guidance
  (`RESEARCH_EXECUTION_POLICY`) tells the Manager to act now using whichever
  research-execution tool its Room allowance currently grants, not to ask
  which part to start or turn the instruction into another confirmation
  loop. Two tools are granted: `agent.delegate` to an available Research
  specialist for an ad hoc investigation, and   `research.start_acquisition` to start a tracked, monitored acquisition Workflow directly
  — a background pipeline (question assessment → query evaluation → strategy
  materialization/activation → initial intake) that reports back through the
  same completion-event mechanism `agent.delegate` uses. The two are not
  mutually exclusive: an ad hoc delegated investigation and a tracked
  acquisition Workflow may run on the same Thread at once.
  **Which tool (or tools) to use, and whether to wait for a delegate's result
  before replying, is the Manager's own judgment call, not a server-side
  gate**: no request text is pattern-matched to force a specific tool or an
  automatic `agent.wait_for_results` call. If the Manager does not wait and its turn ends
  before a delegated child run finishes, the delegation completing later
  still reaches the conversation on its own: `AgentGroupRunLifecycleProjector`
  posts a `ConversationContinuationRegistry` event continuation
  (`agent_delegation_result`) the moment nothing is left waiting on that
  child, so the Room does not go silent just because the Manager chose not
  to block. A child that changed files carries its `[Changes]`
  block (file list with counts and a `rainver://artifacts/<id>` link, never
  the patch) in the delegation result itself — in a Room only, since only a
  Room turn has the resource tools to follow the link — so the `delegation_result`
  message, the continuation and its retry job all hand it on; a turn whose
  instruction carries such a link is granted the resource tools that read it. A Manager that *did* wait is unaffected — that
  case resumes through the dependency-wait path. Both the initial completion
  notification and its retry use the durable resume event to skip results
  already delivered by a wait, even after the waiting Run settles.
  `research.start_acquisition`
  reports the same way: `research_pipeline_outcome` (started, the question
  failing FINER assessment, or a stage failure) and `research_workflow_terminal`
  (the Operation's own later `failed`, `completed`, or `waiting_review`) — see
  `.agent/architecture/SYSTEM_ACTIONS.md` for the full event/idempotency
  shape. `research.cancel_acquisition` is the matching in-Room stop, so a
  report about running research never forces the user out to the web UI to
  act on it.
- A domain-event continuation is the system's turn, not the person's: its
  Runs carry `trigger_origin = 'continuation'` and `cause_run_id`, the Run its
  report is about (a delegation's task-group root, the turn that started the
  research, the discussion's latest wave). Its authority is its cause's
  (`effectiveRunTrigger`), and only while inside that turn's budget
  (`agentOriginContinuation` reports `within_budget` from the container or
  discussion charge; a discussion wave also stays within its spend cap). Past
  the budget, or with no originating turn (a research outcome no Room turn
  started), the cause is not recorded on the Run — only on the message as
  `continuation_cause_run_id` / `continuation_within_budget` for audit — and
  the turn is unattended: its Project writes wait for approval.
- Proposal-card continuation is a system execution instruction, not a human
  chat utterance. The dedicated Proposal-continuation endpoint accepts only a
  Proposal id; the server verifies that it is decided, visible, belongs to the
  same Project and originated in the same conversation, then resolves the
  instruction through `ConversationContinuationRegistry`
  (`.agent/modules/proposals.md`) rather than a Rooms-owned per-type
  switch — Rooms holds no domain knowledge of what an accepted or rejected
  Proposal means next. The registry's typed directive and structured context
  travel alongside the rendered instruction text in the hidden message's
  `metadata_json` (`continuation_directive`, `continuation_context`). It is
  idempotent per conversation/Proposal, remains
  attributable in the canonical Run trace, uses a hidden `system` Room message,
  and is excluded from the visible transcript. An in-flight or successful
  continuation reuses its Run; when every prior Run explicitly failed or was
  cancelled, retry reuses the same hidden instruction but creates fresh Runs.
  The generic message endpoint
  cannot create hidden messages; the next visible message is the Agent's result.
```

A Room requires Project writer authority to create, and every human roster
member must already have Project read access. All later Room operations
re-check that ACL, so Project revocation immediately removes Room access. A
Room's optional Project Folder binding is fixed at creation and remains a
read-only retrieval/context scope; it is not a Conversation execution
Location or Primary Workspace (`architecture/EXECUTION_MODEL.md`).

### Conversation list actions

Project writers who can access the Room may delete idle conversations with or
without messages from either list. Deletion moves the conversation to the
Room's recycle bin (below) without reclaiming Host files. The legacy
empty-only command continues to require an unused conversation and also uses
the bin. Writers can archive idle conversations and restore them from the
Archived tab. Running work, active discussions, queued turns and active Gmail
digests must settle or be paused before archive or deletion. These actions take
the conversation queue lock and recheck Project writer authority under the
Project mutation lock.

### Conversation recycle bin

The Recycle bin tab follows Archived and is shown only to people who can
delete in the Room. On narrow screens the four tabs use two rows. Listing
`GET /api/v1/rooms/:roomId/conversations?status=deleted` requires Room
visibility and Project writer authority (403 otherwise), and
`room.conversation.restore_deleted` checks both at initial admission and
receipt replay (refusals surface as the operation core's 404). The restore
service rechecks authority under the Project mutation lock and evaluates
the deadline after acquiring the conversation locks used by deletion.

Deletion records `sessions.deleted_at` and `deleted_from_status`
(`active`/`archived`). For 30 days
(`ROOM_CONVERSATION_TRASH_RETENTION_DAYS`, `rooms/conversationTrashRead.ts`) the
conversation is listed with `deleted_at` and `purge_after` and can be restored
to the list it came from, with its transcript, execution binding and workspace
unchanged. While deleted it cannot receive turns, and a paused Gmail digest
cannot be reactivated into it. After the window it is neither listed nor
restorable (409).

The hourly `room_conversation_trash_purge` scheduler task attempts up to 20
expired conversations per pass. It selects eligible rows by fewest failed
attempts, then oldest deletion. Each purge runs in its own transaction
under the queue and runtime locks. A failed attempt is recorded after
rollback, with retry delays starting at one hour, doubling to a maximum of
seven days. Removal is limited to content the conversation owns:

- deleted: queued turns, Folder access grants, message input parts, file
  snapshots, input resources (shared resource blobs stay for the existing
  unreferenced-blob sweep), message text origins, discussions no Run group points at, and every
  message that is not an anchor; message media is marked deleted for the
  existing media retention sweep, which unlinks the files;
- kept: Runs and their steps, Run groups, Activity records, execution
  workspaces, Host threads, Gmail digests and token usage. Proposals, Tasks,
  Artifacts, Notes and other Project products reference Runs, not the
  transcript, and are never deleted or rewritten. Messages that a kept Run
  group or discussion starts from, and their ancestors,
  remain as empty rows (content and metadata cleared); kept discussions lose
  their topic;
- the session row is deleted, with its execution binding rows by cascade, only
  when none of the kept tables references it. Otherwise it stays as a
  tombstone: `purged_at` set, title cleared, still `deleted`. The selected
  WeChat destination and its pending reply contexts are cleared in both cases.
  `server/test/roomConversationTrashDb.test.ts` fails when a new foreign key to
  `sessions` is not classified in `conversationTrash.ts`; an unclassified one
  that still blocks deletion keeps the tombstone rather than failing the pass.

Provenance that names a purged message by id (for example a Proposal's
`source_message_ids`) keeps the id but can no longer resolve its text.
An old Room reference is answered by its source without locking it: after the
history is read, the aggregate checks that each source it used is still
unpurged (`stillAnswerable`, `runs/contextTaint.ts`), so a purge that committed
between the source's state and the history read from it makes the answer
incomplete rather than empty. Restore, deletion, purge and the source's own
turns never wait on such a read.

**Legacy deleted rows.** Conversations deleted before migration
`0026_room_conversation_recycle_bin` have `status = 'deleted'` with no
`deleted_at`. The migration deliberately does not backfill them: their
deletion time and previous list are unknown. They are not listed, restored or
purged by the bin and keep all their data. Restoring or purging them is an
explicit operator decision outside this feature.

### Host-bound specialists and direct chat

Room and direct turns share the Host thread admission and dispatch record in
`agentGroups/hostDispatch.ts`.

A specialist Agent may bind its runtime profile to one of the caller's own
remote Hosts and either a Workspace Location in this Project (`location`) or a
daemon-created private workspace (`managed`). The Room roster keeps the normal
Agent identity and uses `trigger_policy = owner_only`: only the Host owner can
dispatch it, while another member sees a visible system notice and no Run is
created. A stale or offline Host is handled the same way, with no queueing or
replay when it returns.

The Project's own Assistant (the Room manager) is provisioned when a user
explicitly opens a Conversation draft. The draft's execution preflight shows
the Agent, Host, configured CLI installation, Primary Workspace, and attachments.
The draft displays compatible saved runtime profiles. Host-discovered CLI
installations are configured on the Agent page or in Project settings for the
Project Assistant before they can be used in a new Room conversation. A
Project with no Folder connected defaults the Primary Workspace to a managed
workspace on the Host, and the preflight says so beside the choice with a link
to Files & Code — the fallback is a visible choice, not something that
happens quietly while the person believes the Agent is in their code. Runtime
profile defaults are suggestions only; initialization pins the selected
Conversation×Agent bindings, including a model/provider and runtime
configuration/policy snapshot. A later edit of the Profile's workspace
default affects new Conversations. Existing Conversations use their saved
Primary Workspace at preflight, send and dispatch. An eligible CLI change
can take effect on the same Host and workspace with a fresh native session.
Incompatible Host or CLI changes block the Run.

A Room send does not compare the Primary Workspace's current Git state with
anything: the execution context's `git_*` columns are the state observed at
initialization, kept for display and audit, and the vendor CLI reads the
checkout itself. The execution-context summary's `can_send` is about the
Host, runtime and workspace being available, never about HEAD having moved.

The shared conversation turn controls stop active Runs through the canonical
Run stop route, retain partial output on cancellation, and show the exact
per-Run `remote_diff` Artifact when a Host uploaded one inside the turn group's
single collapsed Changes summary. An empty diff adds nothing; a missing upload
remains visibly unavailable with a retry action, not mislabeled as no change. That Artifact is
this Run's own change: the daemon captures the working tree as a git tree
object before the process starts and diffs it against the tree at exit,
through a private index file, so a later recipient's diff does not repeat
every earlier Agent's uncommitted edits and the person's staged index is
never touched ([hosts.md](hosts.md), diff capture). The same Artifact is how
one Agent's change reaches another: as a `[Changes]` list and link, see
serialized recipients below. Retry is manual and
idempotent. It requires every current recipient Run to have status `failed`
(`run_ids` and `retry_run_ids`, excluding superseded Runs and delegated
children). A completed recipient (`succeeded` or `degraded`) blocks the
entire retry even if its reply failed to publish. The server checks the batch
under the Room lock and the UI uses the same execution-status rule. Retry
revalidates the original image/file parts against current capabilities, reuses the
original user Message, records new retry Run ids in that message, and marks the
replaced recipient ids as `retry_superseded_run_ids`. Failed Agent replies for
those Runs are retained in storage with `retry_superseded = true` for audit but
excluded by the canonical Room transcript predicate; pagination,
runtime-context tails and both conversation surfaces therefore agree that the
replaced error is not history the person must read. Drafts are kept in
destination-scoped sessionStorage as validated logical references;
they never contain image bytes, absolute Host paths, or credentials. A new
conversation's draft is scoped to its draft (`draftId` on `ConversationSurface`;
the Room page passes its history entry's draft), so one draft never restores
another's text. The shared `ConversationSurface` carries what is written,
picked and being set up across a change of conversation only when the draft
shown becomes the conversation its own setup created, with the caller still
naming the same draft; any other change — another conversation, another
draft, that conversation reached another way, the Project chat panel's
switcher — starts a new lifetime with nothing carried into it.
<a id="draft-setup"></a>A draft's setup (`room.conversation.create`) is asked under one idempotency
key per draft and request (`conversation/draftSetupKey.ts`, kept in
sessionStorage). Its two steps are kept apart, both inside
`roomsApi.createConversation`: the command, sent as
`POST /api/v1/actions/room.conversation.create` with the draft's
`Idempotency-Key` (body `room_id`, `reuse_open_draft: false`), then the
person's read of what it created, a plain
`GET /api/v1/rooms/:roomId/conversations/:sessionId/messages?limit=1` in the
receipt's Space that carries no idempotency key and is never itself replayed.
When the command's answer was lost or failed for the moment (a dropped
connection, a 5xx), asking again from that draft repeats the same POST under
the same key, the operation record answers with the conversation already
made, and nothing is made twice. A refusal of such a repeat (403/404/422, or
a 401) says nothing of what the earlier request made — the server authorizes
the repeat and its answer anew — so the draft does not drop the key: the
composer says the setup may already have created a conversation and asking
again was refused, beside **Set up as a new conversation**, and once access
is back a setup still holding that key asks under it and is answered with
the conversation the first request made. A 401 triggers [session verification](auth.md#session-verification-and-recovery).
Confirmed expiry makes `AuthContext` sign the tab out for re-authentication and run
`clearAuthenticatedBrowserState` (`lib/sessionResidue.ts`), which empties
this tab's sessionStorage, the stored draft setup keys and receipts with the
drafts' text. After such a 401 nothing promises that a stored key or receipt
still answers for its draft: after signing in again a draft asks under a new
key, and nothing in the draft records whether the earlier request made a
conversation; the Room's list shows any it made. A sign-out or an account change clears the same storage.
Authentication itself is unchanged by this. Once the command has answered,
the draft keeps that receipt with its key the moment it arrives — before the
read of the conversation or of the Room's roster, and whether or not the
person is still on that draft; a key asked anew since keeps nothing of an
older answer — and whatever the read of the conversation answers (refused,
failing for the moment, missing), every later setup from it only repeats
that read, however long after, without asking the command again, for as
long as the receipt is held (an ordinary 401, above, clears the stored one).
Until a read authorizes it, nothing of it is shown or opened, and the
composer says the setup already created a conversation it could not open,
beside **Set up as a new conversation**. The key is dropped once the draft
has become its conversation, when the command is refused on the key's first
request (401/403/404/422 — nothing was ever created under it), or when the
person explicitly sets the draft up anew; another draft, or another request,
asks under its own.
When storage refuses a write (full, or private mode), the page keeps that
draft's record in a module-level map; that record, not an older stored one,
answers only in this page and only for the same draft and the same request
(another request from it gets a new key); the stored copy is removed where
storage allows.
That record lives only as long as the loaded page: a reload or a closed tab
loses it, so nothing carries it across a refresh. It is not registered
in-memory residue, so the 401 clearing above does not remove it, but nothing
relies on it surviving a sign-out. A terminal operation record becomes due
for the server's hourly scheduled cleanup (`operation_request_retention`,
`server/src/modules/systemActions/operations/retention.ts`) seven days after
it finished, so the browser replays a POST without a receipt only within
`DRAFT_SETUP_REPLAY_WINDOW_MS` of the key's first request (seven days less an
hour; a record without that time counts as expired). Past it such a setup
asks nothing: the composer says the draft may already have become a
conversation and to check the Room's list, and only **Set up as a new
conversation** asks again, under a new key. A held receipt has no such
deadline: its keyless GET still runs after it, and the server still checks
that the person may see the conversation.
These composer prompts and **Set up as a new conversation** exist only while
that draft is shown and its record is held. A 401 answered with
`auth:required` leaves the draft for sign-in, and nothing promises that the
prompt reappears after signing in again.
What a Room turn, its retry, a delegated child and a summary handoff actually
send the runtime — matched against their Delivery and Invocation Snapshot — is
accepted end to end in [Runtime Context](runtime-context.md#joined-acceptance).

A message addressed to several Agents creates one Run per recipient in one
transaction, but they execute one at a time: the Conversation has one
directory. Every recipient after the first is parked `waiting_for_dependency`
(scope `conversation_serialization`, `agentGroups/waitScopes.ts`) behind
*every* earlier recipient, and the lifecycle projector admits it when those
are terminal. The projector keeps the assigned task and appends the earlier
recipients' replies under a `[Replies already given to this same message]`
heading. The conversation window closes at the person's message. For a pending
resume, the execution claim prepends the identity, rules and window as needed
while preserving this entire suffix. An earlier recipient that changed files (a non-empty
per-Run `remote_diff` Artifact, latest upload) has a `[Changes]` block under
its reply: `git diff --stat`-style lines derived server-side from the stored
diff (path, `+added -removed`, at most 20 files and a summary line, an honest
"at least … truncated" header when the stored diff was cut) and the link
`rainver://artifacts/<id>`. The patch never goes into the prompt; the admitted
Run gains `input_resource.read/search` to read it on demand
(`agentGroups/runChangeBlock.ts`; the read authority is in
`architecture/SYSTEM_ACTIONS.md`). The `agent.wait_for_results` continuation
lists the same block under each newly completed result, keeping the link
alone when the file list exceeds its allowance. A short list names recent
results delivered earlier (`modules/agents.md`). Only Runs that already ran
receive the instruction to continue. The parked Runs hold the turn, so
the next message waits in the queue until the chain completes (or gets `409`
when sent without `queue`; see "A person's message during a turn" under
Discussions).

Each Conversation × Agent owns one live `host_threads` row. It pins the
Location or managed mode, Agent/container identity, adapter, installation, and
opaque vendor session. A first turn, a changed conversation, or a reset sends
the standing context, Project state and the conversation title, and nothing of
the transcript: a fresh session starts empty, as a cleared CLI session does,
and the Agent reads history it needs with `conversation.search` /
`conversation.read`; a restart from a summary adds that summary. Later turns
in the same conversation send only what others said since that Agent's
previous turn. The optional increment keeps the latest 36,000 characters,
or 4,000 when the session reports at least 200,000 context tokens. A notice
identifies the last affected message and how to retrieve missing history.
The triggering message, attached briefing highlights and pending human
instructions stay outside the allowance. See Orca's
[context budget](https://github.com/stablyai/orca/blob/e28abbea41d3c783cafb7c9104f0d104d2fd53f9/src/shared/agent-session/requests/agent-session-context-budget.ts).
Reset context clears the
vendor session and marks the thread `session_reset`; the directory stays.
Summarize context (`summarize-context`) has the Agent write a summary of the
conversation so far into its current session, kept as an Artifact on the
Project and announced in the Room, as is one that was not finished; the session
continues, and the preflight says so before the next send. Restart from summary (`restart-from-summary`)
retires that session so the next turn opens from the summary. Both are the
Host owner's actions, from the roster beside reset. Neither runs on its own
unless the owner turned on the [idle summary](#idle-summary): Rainver never
rotates a vendor session by occupancy; the runtime compacts it
(`modules/hosts.md`, "Conversation summary and restart").
Runtime Context keeps the same boundary: a Room recipient's Work Context scope
is one Conversation with it, so its ledger, checkpoints, host thread and
knowledge-retrieval switch never carry another Conversation's (see
[runtime-context](runtime-context.md#continuity)).

A host-bound turn's `host_prompt_context` opens with the Agent's own identity
block (`agentGroups/agentIdentityPrompt.ts`): the owner's `role_instruction`
first, then the Agent's persona, then the notes it learned where this Room's
audience already reached. The notes come from the Memory module's own delivery
query — **not** through the retrieval adapter, because agent-scope entries are
excluded from the person-facing retrieval index outright (memory search runs as
the instructing person, so an indexed note from a limited Room would come back
in any Room that asked). Both memory sections are bounded: the persona is
clamped, and notes are taken newest-first, whole notes only, skipping one too
large for what is left rather than stopping at it.

The block and the Room execution rules form the turn's **standing context**
(`agentGroups/roomStandingContext.ts`), and it is sent **when it changes**, not
on every turn: into any vendor session that is not being resumed, and into a
resumed one only when its sha256 differs from `host_threads.identity_digest`,
the digest of what that session last received. A revised persona, a roster
change that alters which notes may be delivered, or a rules edit is a new
digest and goes out on the next turn; an unchanged block is not repeated, so a
resumed session does not grow by one copy per turn and its prefix stays
stable for vendor caching. The digest is written **only** by the terminal
outcome of a Run that carried the block and completed
(`PgHostThreadRepository.recordRunOutcome`, `landed`): a dispatch that never
reached the runtime, or failed, records nothing and the next turn sends the
block again — a digest that said "sent" for a turn that never landed would
silently withhold the Agent's identity, which is the worse failure. A vendor
session replaced under a Run that did not carry the block clears the digest,
and a reset clears it outright. The Runtime Context Gateway applies the same
rule to its own standing items — the Agent instruction, Project Instruction
and Brief, bound Skills — through `host_threads.standing_digest`
(`modules/runtime-context.md`, "What an ACP Run is sent"), so a resumed turn
with nothing changed carries the message alone.

What re-sending cannot do is **retract**: a note delivered on turn 1 is in the
vendor session, and adding a member to the Room afterwards stops it being sent
again but does not take it out of what the Agent is already reasoning from.
Only an explicit context reset does that. ADR 0003 §4 is precise about this —
the audience filter guards the moment of dispatch — and this is the same
accepted residual, not a solved problem.

A specialist reached by `agent.delegate` gets the same block: it runs in the
same vendor session as one that was @-mentioned — `host_threads` is unique per
Conversation × Agent — so without it the same Agent would run with its role and
persona on one turn and without them on the next, depending only on how it was
reached.

A sibling Agent waiting on another's Run is shown that Run's **task**, never
its prompt (`runs/runAssignedTask.ts`): the prompt carries the other Agent's
persona and notes, and the Agent is the memory boundary.

Direct chat sends no identity block and no Room rules: its Run prompt is the
message alone, and the Agent's instruction reaches the session as a Runtime
Context standing item (`modules/runtime-context.md`). Notes an Agent learned
in Rooms are not delivered into a direct chat.

When the standing context is due on a turn, `roomRunPrompt` includes it in
the Run prompt with the assigned task. The Runtime Context Gateway acquires
that prompt as a required Room recipient-instruction item before the canonical
current user message; the accepted Delivery and Invocation Snapshot include
its safe projection. The ACP adapter renders the Delivery and does not append
the raw Run prompt again. The freshness and landed-outcome digest gates above
still decide when standing context is included. Both server and remote Host
Agent Runs pass through this Gateway.

The person's message is delivered once, as the Delivery's current input. The
Room increment ends before it, and when this Run's assigned task is that whole
message the prompt says nothing about it: a resumed turn with nothing said
by others since the Agent's last reply has no Room prompt at all, and the ACP
adapter then sends the message verbatim. A
routed segment that differs from the message is stated in full under
`[Assigned task for this Room turn]`. A Run without a Room conversation
backend has no `chat_turn` message, so its current input is its own Run
request and the task stays in the prompt. Routing context is omitted
for a single-segment message, and names the current Run's segment by reference
to the assigned-task section (`agentGroups/service.ts`,
`roomRoutingInstruction`).

The Agent's CLI state on that machine is scoped the same way. Its runtime
profile — login, vendor sessions, and whatever the CLI remembers on its own —
is keyed by **Agent × container**: this Conversation for a Room turn, the owner
for a direct chat ([`hosts.md`](hosts.md), "The runtime profile"). Two
specialists in one Room, and one specialist in two Rooms, therefore share
nothing the CLI remembers, which is the substrate half of
[ADR 0003](../decisions/0003-memory-proposal-flow.md) §6 — Rainver owns the
Agent's identity and its distilled Memory, and the CLI's own auto-memory stays
delegated scratch it never reads or imports.

The same owner-only gate permits a direct chat with a host-bound Agent. Direct
chat has one `host_threads` container per Agent × owner, renders recent messages
from that session, and exposes
`POST /api/v1/agents/:agentId/chat/reset-context`. Deleting the person's last
active direct session of the Agent (several direct sessions share the one
container) closes and archives both the Agent's runtime profile and, when
Rainver managed it, the workspace; the first later message may opt into restoring the newest
archive, but never restores the vendor session. Removing a Room specialist
follows the same archive-not-delete rule, with offline archives replayed on the
daemon's next heartbeat — with one distinction the shared Conversation cwd
forces: the departing Agent's **profile** is always archived, while the
**workspace** follows only when the last Agent leaves the Conversation.

`POST /api/v1/agents/:agentId/host-state/reset` clears an Agent's CLI memory on
one Host outright: every profile archived, no workspace touched, and that
Agent's vendor sessions on the Host retired. It is the journaled
`agent.host_state.reset` Host command (`.agent/modules/hosts.md` "Host
commands"); launches of that Agent on that Host wait until the Host settles it.

What a remote Host receives is prompt content, not server-brokered Runtime
Context; credentials, memory reads, and provider state do not cross to the
Host. Managed directories remain per container, so a direct chat cannot see a
Room's files and one Room cannot see another's files without an explicit pull.

### Mutable roster and Room-only privacy

The Members view (`RoomRosterPanel.tsx`) lists people and Agents. **Add
Agent** opens a searchable, paged dialog (`AddRoomAgentDialog.tsx`, server
`q`/`limit`/`offset` on `agent-candidates`) that lists this Project's Agents
first (`in_project`) and then other Agents from the person's library; adding
one of the latter also adds it to the Project's Agents, in the same
transaction as the roster change (`PgProjectAgentRepository.upsertActive`).
Presets and **Create a new Agent** stay in that dialog; creating returns to
this Members view with the new Agent named for a one-click add. Removing an
Agent from the Room leaves its Project link.

The managed `system_assistant` participant is the hidden, system-controlled
Manager and is immutable through the roster API. Project-writer Room members
may add visible existing Agents or instantiate one of the server-defined
presets, and may remove specialists without deleting the Agent or historical
messages. Preset creation, like every Room write, is a core command: the
caller's `Idempotency-Key` replays it. A preset added without a chosen Host Profile copies the
Manager's Host-bound runtime profiles, each on its own Host and admitted for the
person adding it; a profile that person cannot run there is left out, and the new
Agent keeps its own Server Runtime default.

Agent roster writes require active Room membership and Project write access.
A specialist is restricted if its visibility is not `space_shared` (`private`
or `selected_users`) or its `access_project_id` points to another Project.
Only the owner may use `room.agent.add` to add a restricted specialist or
repair its Project link (others get 404). Direct linking through
`project.agent.add` has its own eligibility checks.

- **First add.** For a restricted specialist, `room.agent.add` requires
  `confirm_room_share: true` only when other active humans are present or
  the Agent is cross-Project. For cross-Project use, the Agent owner must
  confirm even when alone and also receives a grant. Reading both
  Projects never replaces it.
- **Re-add.** If the specialist is already active and either needs no grant or
  lacks explicit confirmation, the add repairs the link without refreshing
  grants or advancing `roster_revision`. A confirmed restricted re-add refreshes
  grants and advances the revision even with the same audience.
  The roster shows **Authorize members** to the Agent's owner only if the
  owner is an active Room member with Project write access, the Agent appears
  as restricted in the loaded candidate list, and another active human
  member lacks an effective Room-only grant. This applies to
  same-Project `private` and `selected_users` Agents as well as cross-Project
  Agents. For example, a later mainline member may have Project access
  but still need a grant.
  The action uses a confirmed re-add without requiring Agent removal or
  workspace restoration. If offered, the restore option is unchecked by
  default. Selecting it requests a restore but does not guarantee success.
- **Preset.** `room.agent.add_preset` creates a private Agent owned by the
  caller. If there are other active human members, sharing requires the
  boolean `confirm_room_share: true`. The server grants use to those members
  as read in that transaction. The request carries no grantee list to verify.

Missing required confirmation returns 409 (`private_agent_share_confirmation_required`)
with `member_ids` and `members: [{ user_id, display_name }]` from that transaction.
For both the first restricted add and a confirmed refresh, `room.agent.add`
checks `share_private_with_member_ids` against the exact set of other active
human members. A mismatch returns the same 409 with the current list.

`room_agent_access_grants` authorize use in one Room only. They are independently
revocable and leave ordinary Agent visibility and source Project ACLs unchanged.
Removing a member revokes their grants and preserves historical output.
Cross-Project role/persona/system instructions, Agent Skills and foreign
memory are withheld. See [Agents](agents.md#reusable-agent-identity-and-project-boundaries).

`agent-candidates` also takes `source_role_id`, a server filter over the whole
eligible set (the plugin assistant setup reads it to its last page).

Human invitations snapshot the active restricted-specialist roster at the Room's
`roster_revision`. Invitations activate immediately with all required owner
approvals. Otherwise they stay pending and each affected owner sees only their
own approval action. A revision mismatch at activation returns 409
(`invitation_snapshot_stale`), including after a confirmed grant refresh.
Specialist additions or removals, Agent status changes and ownership changes
can also invalidate the snapshot.
The current owner may transfer ownership to an active Room member with Project
writer authority. If the owner loses Project-writer authority, a Project owner
or Space owner/admin may atomically claim the suspended Room; this reactivates
or inserts the claimant's Room membership without deleting history.

### Conversation audience

A Room's audience can grow; an existing conversation's does not grow with it
unless the invitation says so ([ADR 0018](../decisions/0018-room-as-visibility-boundary.md#6-conversation-history-on-room-join)).
A Room is one person's or several people's by its human audience; how many
Agents it holds is independent of that.

- **Invitation.** `POST /api/v1/rooms/:roomId/invitations` accepts
  `share_history` (default `false`). A pending invitation with the other
  choice is replaced. The invitation response carries `share_history` and,
  for the inviter and invitee once active, `shared_conversation_id`.
- **Activation** (`rosterService.activateInvitation`, under the Room lock,
  before the member row): when `share_history` is false,
  `freezeConversationAudiences` (`rooms/conversationAudience.ts`) records every
  unfrozen conversation of the Room (active, archived and recycle bin) in
  `room_conversation_audiences`, plus one `room_conversation_audience_members`
  row per person `roomAudience` returns. That is the read gate's audience, so a
  mainline's is every Project reader. It then opens a draft titled
  "Shared conversation" (`metadata_json.opened_for_invitation_id`). A Room with
  no conversation freezes and opens nothing. Already-frozen conversations are
  never widened, whatever a later invitation chooses.
- **Reads.** `roomConversationAudienceSql` (`access/contentAccessSql.ts`) is
  ANDed into every conversation-scoped read the Room gate covers:
  - `getConversation(…, viewer)`, `listConversations` (with counts), the
    Project conversation list, Rooms index counts and last activity, and draft
    reuse;
  - archive, restore and delete by id (404);
  - `getRoomConversation` (messages, references, live input), attachments,
    media, input resources and Skills;
  - attention reads, Run groups (`isActiveRoomUser(…, sessionId)`), and Runs and
    their work products (`roomRunReadAccessSql`, which covers Run streams too);
  - Run execution admission;
  - Runtime Context work-context scopes and delivery locks.

  `roomAudience(db, space, room, sessionId)` answers "who already read this
  conversation" for Thread References and plugin data audiences.
- **Display.** `RoomConversation.audience` and `ProjectConversation.audience`
  are `{ restricted, other_member_names }` (`ConversationAudienceSchema`) on
  the Room list, detail and the Project conversation list, so a conversation
  always names who actually reads it. Every label reads the freeze's own
  predicate, `roomAudienceMemberSql` (`access/contentAccessSql.ts`): every
  Project reader for the mainline, enrolled on its roster or not; the active
  roster for a limited Room; in both cases an active user who still reads the
  Project. `roomAudience`, `conversationAudienceColumnsSql` and
  `ROOM_AUDIENCE_SQL` (Room list, detail, Project list sections) all use it,
  so a label never omits an unenrolled mainline reader and never names
  somebody who lost the Project. `ROOM_AUDIENCE_SQL` aggregates the names and
  their user ids in one ordered pass (display name, then id); `RoomDetail`
  carries the names, and the personal Assistant's `rooms.get` read also the
  ids (`other_member_ids`, internal to that read, never in the browser body or
  a mutation response), so a released detail is attributed to exactly the
  people it names. The conversation list's model read (`rooms.conversations`)
  has its own query (`listConversationRecords`: the same Room gate and
  audience predicate, each conversation's own record with
  `audience_other_member_ids` from `conversationAudienceIdsSql`, ordered by
  `created_at DESC, id DESC`, no message, Run, count or revision), so the
  browser list, its activity order and its revision are unchanged; see
  `agents.md` for what the personal Assistant is given of a conversation (its
  own record, never its title or last update) and that it is given no message
  text. The Rooms index `person_count` counts with the
  same predicate (the viewer included), so its number matches the names. The web names a frozen conversation's own
  audience in the desktop and mobile Room headers, the Project chat panel and
  the Project conversation list; a phone drawer that lists a Room's
  conversations names the Room's audience.
- **Approvals.** `RoomPendingApproval.share_history` (the Rooms page) and
  `RoomInvitation.share_history` (the Members view's own approvals) tell a
  private Agent's owner, before approving, whether the invitee is given the
  Room's earlier conversations. The roster keeps the chosen person and history choice when an
  invitation fails, including after its share confirmation.
- **A Room of one.** The limited-Room dialog creates a Room with nobody else
  picked: the creator and the Agents they add.
- **Agent notes.** A note records `memory_entries.origin_session_id`. The
  dispatch audience is the target conversation's (`renderRoomStandingContext`
  takes `sessionId`). A note reaches a dispatch only if that audience can read
  its conversation. A note without one is held to every frozen conversation
  of its Room created no later than the note.
- **Lifecycle.** Frozen audience rows stay on a recycle-bin tombstone
  (`SESSION_BINDING_REFERENCES`) and go with the session row.

## Per-message identity

The instructing human for a Room-dispatched run is resolved from the
triggering message's sender, never from the Room or a stored group owner
(ADR 0002). `RoomService.sendMessage` opens a fresh `agent_run_group` per
message with `manager_user_id` set to the current speaker; the run created for
that dispatch carries that speaker's `instructed_by_user_id`. This is a
security boundary, not a convenience: `instructed_by_user_id` is the retrieval
viewer identity. It does not select or replace the Conversation's CLI runtime;
all speakers use the same pinned Conversation × Agent runtime while retaining
their own authorization and attribution (`modules/agents.md`, ADR 0008).

After the Room and conversation read checks, each visible human message carries
the display name for its stored `user_id`. The page, single-message read, and
send response use the same projection. It also applies to readable messages
from people who have since left the Room.

## Message text origin

The Room send records, in the transaction that writes a person's message, how
its text was entered as the sender's own composer describes it
(`room_message_text_origins`, migration 0054, `rooms/messageTextOrigin.ts`;
`SendRoomMessageRequest.text_origin`): `typed` when every character was typed
into the composer's editor, `appended` otherwise. `ConversationSurface` sends
`appended` when appended text (a long paste, text file or voice transcript) is
non-empty, and when the draft took a paste or drop into the editor however
short, a dictation, a restored stored draft, or an undo or redo in the editor
(`RoomMessageComposer` `onUntypedInput`: ProseMirror's `paste`/`drop` `uiEvent`
or a history transaction, which can bring back a cleared paste, another
draft or a sent message). `draftNotTypedRef` is cleared only when a draft that
held text is emptied. A queued send keeps the description in its stored
request and the queued release records it when it posts
(`RoomMessageQueue.post`; never for an external input).

The row is written only by `dispatchRoomMessage` for a person's message it has
just inserted (no existing message, no WeChat reply) with no input parts, and
only when the send described its input. It is bound to the message, its Space,
conversation and author, and to the SHA-256 of the stored text, read from the
message row itself. Every other path records nothing, and neither does any
message written before the table existed.

It is a description only. A client's word about how its own text was entered
proves nothing about where the text came from, so no read is admitted or
refused by it: the browser's transcript, notices and what the personal
Assistant's model may be given (`modelRoomMessageSql`, [AGENTS](agents.md)) are
all decided by what the server itself recorded when it wrote the message.

## Addressing and routing a message

One rule decides what an `@Agent` mention means, in the composer, the server
and Agent replies alike (`agentMentionRoute` / `parseAgentMentions` in
`packages/protocol/src/roomDiscussions.ts`). A mention cluster (adjacent
mentions on one line; a line break always ends a cluster, so each line is
judged on its own) that opens the message or a line — only whitespace and list
markers (`-`, `*`, `+`, `1.`, `1)`) before it on that line — is an
**address**. Any other mention is a **reference** to an Agent the text talks
about, including one on a quoted (`>`) line, which reproduces someone's
words. Code spans and fenced blocks never mention anyone; CJK text keeps its
existing word-edge rule, so `派@Codex去查` is found, and is a reference.

A person's message routes by default:

- no mention — to the conversation chair (the Room manager until the person chooses another participant);
- an address — `direct` to the addressed Agents, one recipient segment per
  address cluster (`@A do x` / `@B do y` on two lines are two segments, the
  first also carrying any text before it);
- only references (`你可以派 @Codex 去查`) — `agent_coordination`: the whole
  message to the manager with the referenced Agents as
  `coordination_target_agent_ids`.

`RoomMessageComposer` shows the route as one line under the editor whenever
the draft mentions anyone — "→ To the manager to arrange · with Codex · Send
directly to Codex instead", or "→ Direct to Codex · Let the manager arrange it
instead" — in both the full Room and the Project sidecar. The link switches the
route for this draft; the choice holds while the draft's mentions are unchanged
and is saved with a browser draft, and a send or clear drops it. A direct send
of a reference-only message gives each mention cluster its segment.

Delivered content keeps `@Name` as written, in the message and in every
segment. The server checks every recipient and coordination target is an
active Agent member of the Room (422 otherwise; targets on a direct send are
refused), drops the manager from its own targets, records `routing_mode` and
`coordination_target_agent_ids` on the person's message, and stores the
targets in the manager Run's `model_override_json.room_coordination`. The
manager's assigned-task section then names them in a "[The person asked you to
arrange this with]" block, asking it to delegate to them with `agent.delegate`
unless that is clearly unnecessary (`agentGroups/service.ts`,
`roomCoordinationSection`). Retry and a queued message's later posting route
the message the same way; a retry keeps the targets still in the Room. A
selected Skill is checked against the effective recipients — the manager under
coordination.

A recipient can be chosen before the message is written: the Project chat
panel opened by `openProjectChat` with `recipientAgentId` (a plugin setup), or
the Room page opened with `?recipient=<agent id>` (the personal Assistant's
Rooms tab, [agents.md](agents.md#account-personal-assistant)). Both become the
shared conversation's `recipientAgentId`. The Room page reads `recipient` once,
together with the destination it came with — the `conversation` it names, or
the new conversation (`new=1`, then the conversation that draft becomes) — all
from the one address that navigation opened, also when the Room page was
already open, and removes only `recipient` from it
(`agent_groups/roomRecipient.ts`). Choosing the same Agent again is a new
choice. It applies only
there: opening another conversation, starting a new one or leaving the Room
drops it, and coming back does not revive it. A new conversation's recipient
belongs to the one draft the handoff's address opened — that history entry —
and to the conversation that draft's own setup makes of it; another draft of
the same Room, even at the same `new=1` address (the person going back or
forward in the history), and a conversation an earlier draft became take no
recipient. A setup answers only for the draft it was started in: once the
person has left that draft its answer never opens a conversation, rewrites the
address or replaces the draft now shown. An address without a
conversation or `new=1` hands over no recipient. In the Project chat panel
the Agent goes with what that `openProjectChat` opened, and only when the read
it started is of the Room and Project it named — a named Room refused
(403/404) falls back to the mainline without it, and a read that fails drops
it. Each handoff and each read of the panel takes the next read generation, so
a handoff at once makes every read already out an old one: whatever such a
read answers — the Room, a refusal, the fallback to the mainline, same Room or
another — neither takes up nor drops that handoff, nor moves the panel. The
same holds for what else reports on the panel: the Room's list poll stamps
each read with the generation it was asked under — none, when it is asked
while a read of the panel is under way — and a list or refusal counts only
when both asked and answered under the same settled read: one asked before
the latest handoff or read, asked while a read was under way (even when it
answers after that read settled), or answering while a read is under way,
changes nothing — not the list, the remembered conversation, the selection,
the handoff, nor the revision the poll asks from next — and the poll goes on
to report for itself; the
open conversation's own refusal counts only while no read is under way. When
the panel's current read finds a Room refused — its own read, or the current
list poll, since the list is read as the viewer of the Room itself — the
recipient handed over for that Room goes at once, before the reload (the whole
Project's, when the Project itself is refused), so access coming back by then,
or the person choosing that Room again, brings nothing of it back; only a new
handoff does. A refusal of the open conversation alone leaves it: the reload
decides. The recipient goes with: the
conversation it names (none, when that one is not readable there, and
then no new draft either), else the conversation the panel opens (a plugin
setup names none), else a new draft — a new one, so a
setup an earlier draft started cannot carry the recipient off — and then the
conversation that draft's own setup makes. Another conversation or draft shown
in the panel — one picked in its switcher, a new thread — takes no recipient
from it; back on the conversation or draft it went with, it is there again, as
that draft's text is (`projects/sidecar/ProjectChatSidecar.tsx`). The panel
keeps one new-conversation draft per Room for the browser tab; once it has
become its conversation, the next new thread is a new draft. The composer says
"New messages go to <Agent>" with **Clear recipient**, and a message that
addresses nobody goes directly to that Agent as its one recipient segment.
While a discussion is active, a chosen recipient (and each new choice of it)
starts the composer on **Ordinary message**, so the discussion never silently
takes the message. The line describes the decision the send itself uses
(`conversation/roomSendDecision.ts`), in its order: a mention inside a
sentence sends it to the Room manager to arrange first ("not directly to
<Agent>", unless the chosen Agent is the manager); an opening address sends it
to the Agents named — still "New messages go to <Agent>" when that is the
chosen Agent, the names when it is among others, "…not <Agent>" otherwise.
A message that joins the **Current discussion** is not sent to the chosen Agent
by default: the server dispatches `discussion_id` with the message's own route
(the Agents an opening address names, otherwise the manager) and then makes it
part of the discussion, so the line says both — "joins the current discussion
and goes to <names>", with "…not <Agent>" when the chosen Agent is not among
them (and, naming nobody, that **Ordinary message** sends it to the chosen
Agent). While the Agent would take the
message but is not an active participant of the conversation, the send is held
with guidance to add it in Conversation settings. A `conversation` the page cannot show
(archived, deleted, refused or not in the person's list) is reported as
unavailable with **Back to conversations**; the page never opens a new draft
in its place, so nothing written there can go to a conversation the person did
not choose. Only the Room's complete list says a conversation is not there —
the Room's own load or a `complete` or `unchanged` background refresh, either of which also
settles a list the older pages had left incomplete — and a recipient handed
over for it is then dropped at once, so a later refresh that lists it again
opens it without that recipient. Every list read goes through one merge,
ordered by when each read was requested: the newest request is the answer.
A read requested before the complete list already applied — the Room's own
load whose older pages answer or fail late, a partial page, an incomplete
refresh — changes nothing. A complete list requested before the page created
a conversation, sent into it or read it — including that conversation's own
read below, even while its full message page is still out — keeps that
conversation (and its composer and recipient) until a later list shows it;
one requested after is the answer, and drops it at once even while other
reads of the Room are still out. In the same way a complete list answers for
the conversation the address names only if it was requested after the page
began asking about it — after the handoff to it was made and after its own
read was sent, on any **Try again** (a retry ends the earlier read's verdict,
not that it was asked): a list requested earlier that answers first leaves
that read to decide (a refusal from it still makes it unavailable at once),
and one requested later decides, dropping its recipient even while that read
is out. The handoff is taken up while its address first renders, together with
its recipient, its count and that moment, so a conversation handed over on a
Room page already holding an older complete list is read on its own once
rather than judged by that list.
While the list is
incomplete — its older pages still being read, or failed for the moment, or
the background refresh's pages disagreed — a
`conversation` missing from it is not called unavailable on that alone: the
page shows it loading and reads that conversation on its own (its first
message page, which returns the conversation record). Entering the Room at a
conversation (or `new=1`), including the first entry from the Assistant, the
page shows the Room as soon as its details and first conversation page are
authorized, so that read starts without waiting for, or being blocked by, the
older pages. Readable and active, it joins the list and opens with its
handed-over recipient; refused (401/403/404) or no longer active, it is
unavailable and its recipient is dropped; failing for the moment, it says it
could not be loaded this time, with **Try again** and no composer, and keeps
its recipient, so a later read that lists it opens it with that recipient.
That verdict belongs to one read — of that conversation, at that retry, for
the handoffs made up to it: leaving the conversation, retrying, or a new
handoff of the same conversation reads it again, and an earlier read's
refusal, even one arriving late, never drops a newer handoff.
When the Room's older conversation pages fail for the moment (a 503 or a
dropped connection, not a refusal) after the opened conversation was shown,
it stays open with its recipient, and the list says **Older conversations
could not be loaded** with **Try again**, which reads the list again without
closing it. A refusal (401/403/404) of the Room's reads — its details, its
first conversation page, or an older page the opened conversation did not
wait for — drops what was read of it, including the handed-over recipient and
the composer, when it arrives — the Room details and its first conversation
page are read together, and each one's refusal acts even when the other failed
first for the moment or has not answered — so a later successful read does not
bring the old handoff back. The same holds for a refusal of a background
refresh or of the open conversation's reads: every handoff to that Room made up
to it goes, including one for a new conversation (`new=1`, no conversation yet);
the person choosing again
afterwards is a new handoff; a read replaced by a newer one, for a Room since
left, or for a conversation since left changes nothing. Opening the page sends nothing; the person's send is the ordinary
Room send, checked by the server like any other (`AgentGroupsPage.test.tsx`,
`room-handoff.browser.mjs`).

## Message send transaction

An ordinary send reads the roster under a shared Room lock. It first holds
the Project key, then the Room `FOR SHARE`, then reads membership again
after any wait. Separate conversations can send concurrently. Roster changes
still wait for the send. The conversation turn and queue locks still order
messages in one conversation. Discussion joins and live input to an active
Run keep their existing writer locks.

An ordinary Room message that can resume a Host thread reserves the thread
and writes `host_thread.pending_room_prompt` on the recipient Run with the
conversation title and Project context for a possible reset. The receipt
commits with the message, Run and durable dispatch or dependency wait. It
does not wait for historical Note receipts, standing context or transcript
increments. Initial turns, explicit retries, summaries and model handoffs
retain their own prompt preparation.

After routing, `claimRunExecution` checks current execution authority and
invokes the Room resume policy supplied by server composition.
`runs/roomResume.ts` locks the reserved thread, Session and queued Run and
checks the exact vendor session against current Note grants. A valid session
receives the visible increment before the triggering message. A revoked
session is retired and the fresh prompt includes Project context, identity,
rules and title without transcript replay. The claim saves the prompt and
identity decision, clears the marker and starts the Run in one transaction.
The adapter uses that decision and rechecks the actual launch independently.

The send transaction reuses [named PostgreSQL statements](../architecture/DATABASE_AND_TRANSACTIONS.md#transaction-helper-pattern)
on warm connections. Every send still checks the current roster and permissions.

`room.message.send` allows 1 s for a database lock, 3 s per statement and
5 s for transaction work. These are failure limits. If a limit expires the
transaction rolls back and returns HTTP 503 with
`operation_temporarily_unavailable`. Retry the same payload with the same
idempotency key. The committed receipt precedes the web client's message
readback and does not wait for the Agent to start.

## Ordinary send into an active turn

The composer's ordinary Send reaches a running turn
(`rooms/liveInputRouting.ts`, `RoomService.sendIntoActiveRun`).
The web client asks for it with `live_target: "auto"` on `room.message.send`;
other callers (Agents, verification actions) omit the field and keep the
earlier behaviour. The message's own route still picks the Agent — the
manager for no mention or a reference-only message without coordination
targets, or the single Agent one direct segment addresses. The server never
widens that choice: several recipients, coordination targets, attachments,
task focus refs, attached references and a joined discussion keep their
ordinary meaning and are sent or queued as before. A message waiting in
`room_queued_messages` also keeps the new one ordinary, so it never overtakes
them.

Candidates are that Agent's `running` or `waiting_for_dependency` Runs in this
conversation (its own turns and Rainver-delegated child Runs, which share the
parent's conversation). Automatic routing first checks whether the conversation
contains any Run in those states. When there are none, the ordinary send uses
its usual admission without waiting on the Project audience locks for live input.
Each live candidate must pass `authorizeRunCommand(..., "steer")`
(owner or instructing person), and each must be able to take text now. A
running Run qualifies when its process-local live channel is available here. A
parked Run qualifies only when it waits on `agent.wait_for_results`: not
conversation serialization, not an automatic handoff, not a handoff turn
(`agentGroups/waitInput.ts`).

- **One candidate**, running: `recordRunLiveInput` saves the canonical user
  message linked to that Run, appends the pending `run.live_input` event and
  enqueues the delivery Job, in the send's transaction. It checks the live
  binding and running status under the Run's row lock. Parking waits for that
  transaction before its resume can collect the message. Delivery and its
  `pending`/`injected`/`not_injected`/`unconfirmed` outcome are the existing
  run-live-input path. The receipt is `status: "live_input"`, `delivery_state: "pending"`.
  The server returns that committed receipt independently of runtime delivery.
  It starts an immediate delivery attempt on the accepting process and the
  durable Job can recover it if that process stops.
- **One candidate**, parked: `recordDeferredRunLiveInput` takes the Run's row
  lock, rechecks the wait, saves the message and appends a pending event with
  `mode: "with_results"` (`delivery_state: "deferred"`), and enqueues the wake
  Job ([below](#a-message-for-a-coordinator-that-is-waiting)). Where the wake is
  not possible, the
  resume (`queueWaitingDependencyRunIfReady` → `takeDeferredRunLiveInputs`)
  joins the lifecycle transaction, which locks the conversation queue,
  Project audience, Room roster, runtime admission and group before taking
  the waiting Run rows. It checks the waiting round ID and dependency IDs before
  reading input and in the requeue update. Older waits without a round ID
  match by their waiting state and dependencies. It owes the turn every
  unclaimed, unsettled input of the Run,
  not only the `with_results` ones: an input sent while the Run still ran and
  not yet taken by its delivery Job (the last child finished first) is carried
  too, and its late Job finds the outcome. A claimed input may have been
  injected and keeps its own outcome. Before carrying an input the resume
  checks its sender again — `authorizeRunCommand(..., "steer")` and read
  access to the conversation, for the message's own author, in this Run's
  conversation. Inputs that pass are appended as "Additional input from the
  person while you waited" and settled `delivered_with_results`; the others are
  settled `not_injected` and never enter the prompt. Both in the resume's
  transaction, so an input recorded concurrently is either carried or refused as
  no longer waiting; it is never carried twice.
- **Several candidates**: a 409 with `code: live_input_target_choice_required`
  and the candidates (Agent, running or waiting, delegated, started). Nothing
  is recorded. The composer keeps the draft and offers each Run, or "Send as a
  new message". Candidates that would read alike add their start time, and
  their place in the list when even that repeats.
- **An explicitly chosen Run** (`live_target: { run_id }`) is never replaced.
  If it is no longer a candidate, its channel refuses, the route no longer
  reaches its Agent (coordination targets, attachments, focus, a joined
  discussion), or messages already wait in the queue, the send is a 409 with
  `code: live_input_target_unavailable` and the Runs that still can take it
  (possibly none). Nothing is recorded, sent or queued; the composer says so,
  keeps the draft and offers the remaining Runs or "Send as a new message".
- **None** with `auto`, or the live channel refuses before recording
  (`LiveInputRefusal`, rolled back to a savepoint): the same request continues
  as the ordinary send/queue.

Admission, claim, deferral, settlement and recovery take the Run row
`FOR NO KEY UPDATE` before touching live-input events. That row lock orders
live-input decisions while allowing event inserts to check the Run foreign
key with `FOR KEY SHARE`. Delegated completion, grouped completion and
waiting-Run reconciliation serialize on the enclosing group before resuming
waiters. They append events after Run and admission writes, so the event lock
of one waiter is never held while locking another waiter. Delegated completion
still appends one lifecycle event each to the child and root before appending
input outcomes, all in the same transaction. An existing waiter suppresses
the separate Room notification. Where no waiter exists, notification and
retry use the same conversation scope and the existing savepoint.

A live input still unclaimed when its Run parks on `agent.wait_for_results`
(the Run was yielding) is converted to a deferred one by its delivery Job or
the recovery sweep, not dropped. Inputs of a parked Run that is stopped or
cancelled settle `not_injected`. The sweep excludes inputs a still-parked Run
keeps for its resume in SQL, before its 200-row limit, so any number of them
never starves the orphans behind them. For each candidate it rechecks the
current Run, claim and outcome under their locks. A claim that appeared
during the scan settles as `unconfirmed` when its outcome is unknown.

The addition's own message shows its state (on its way, arrived, not
arrived), and the composer lists only an addition that did not arrive, is
unconfirmed or cannot be read, with the start of its text. The state is read
from `GET /runs/:id/live-input?message_id=` until it is settled: first
read shortly after the send, then every few seconds. A status that cannot be
read three times in a row stops being polled and can be dismissed; the
server's delivery is unaffected. Only a `not_injected` addition offers "Send as
a new message", and only as the person's explicit new ordinary send: one send
at a time, only when the conversation can send, with its current backends and
one idempotency key per attempt. The replacement's body and key stay paired
after an uncertain outcome. An `unconfirmed` one is never resent
automatically. A pending choice is dropped whenever anything that decides the
send changes — text, route, attachments, references, focus or discussion. A
send whose result was not learned (failed connection, 409
`idempotency_in_progress`, or failed read-back after the command returned)
reuses its idempotency key when the identical request is sent again. The
server can then replay the original receipt. A replayed queue receipt remains
successful after its entry leaves the queue, and the surface refreshes the
transcript to reflect the current state.

## A message for a coordinator that is waiting

A person's message to a Run parked on `agent.wait_for_results` wakes it at once
(`run_live_input_wake`, `agentGroups/personInputWakeJob.ts`,
`wakeWaitingRunForPersonInput`). Its delegated Agents go on working: only the
person's words, relayed or acted on by the coordinator, change or stop them.

- The woken turn is told the message, which Agents still work and that it owes
  the same wait. `output_json.waiting_for_results.observe` marks it
  (`agentGroups/observingWait.ts`). It is read-only and starts without the
  writer's lease ([Hosts](hosts.md#location-lease-task-worktrees-and-git_after)),
  so no copy of the workspace is made and a single writer is never disturbed.
- It can answer, `agent.message_run`, `agent.cancel_run`, and `agent.delegate`.
  Its answer is posted as a message (`addRoomAgentInterimMessage`); the Run's own
  reply is still written once, when it ends.
- When the turn ends, the Run parks again on the same results plus any Agent it
  started (`parkObservingRunAgain`), even if all results arrived meanwhile: the
  ordinary resume brings them and write access. If the turn failed, its messages
  are carried again with the results (`unanswered_message_ids`).
- A Host that does not report `workspace_read_only.observe = 1` with verified
  read-only launches keeps the earlier behaviour: the message arrives with the
  results.

`agent.message_run` passes a requirement on to one active Run the caller
delegated in this conversation, for the same person. It enters that Run the way
a person's addition would, saved as an internal instruction in the
coordinator's name (`relayed_by_run_id`), never as the person's words.

How a runtime treats a command that is running when input arrives is the
runtime's own design. Rainver delivers at once and neither stops commands nor
waits for them ([Runtime adapters](runtime-adapters.md)).

## Conversation chair and explicit instructions

The line above the composer names the chair and is where a writer changes it: a
menu of the conversation's active participants
(`conversation/ConversationChair.tsx`), in the Room, Project sidecar and
Conversations alike. The choice takes effect from the next message, leaves the
draft in place and starts no Agent turn; sending waits until it is saved. Someone
who may only read, or a conversation with a single participant, sees the name
alone. A lost chair is replaced from the same menu. While a message is queued
the change is refused and the notice says to wait for the queue.

The same change can be typed. In the initialized Web Room composer, type an instruction as the entire message.
Examples include “Invite Ada to this conversation”, “Remove Ada from this conversation”,
“Make Ada the chair”, “请邀请 Ada 加入本次对话”, “把 Ada 拉进来”, “移除 Ada” and “请让 Ada 主持”.
Use the exact active Room name of the Agent. The composer recognizes a small set
of imperative forms. It does not interpret conversation history, quoted lines,
pasted drafts, voice additions, references or model outputs as commands. A recognized
instruction uses execution preflight and a revision-checked change instead of
sending an Agent turn. When several candidates or runtimes match, choose one and
send again. Parentheses are part of the exact name. A matching but
unavailable target leaves the draft in place. Text that matches no Room
name, including “移除 lodash 依赖。”, is ordinary conversation.

For the Agent tool, a directly instructed manual root may submit one
`participant_changes` delta for the uniquely named Agent in its own typed
trigger message. The author, Session, text digest, action, target, participation
revision and existing runtime bindings are checked. Pasted or indirect
instructions, delegated work, full replacement lists and Agent-selected
chairs are refused. The text-origin declaration alone grants no authority.

The execution initialization operation accepts a person-only `chair_agent_id`
with `participants_revision` on an initialized Room conversation. This change
cannot be combined with participant, workspace or additional runtime changes.
It verifies writer, audience, use authority and current participation under
the Room and conversation locks. The queue must be empty. Only the chair in
Session metadata changes. The managed Room manager stays on the roster.
Removing or losing access to the chosen chair makes the selection unavailable.
The message page returns `chair_unavailable` in that case. Choose another
participant explicitly to restore ordinary routing.

For Web user turns, the server resolves the chair for live input, default
delivery, coordination targets and the per-message group's manager. Addressing
a participant affects only that message. Existing group membership, delegation
budget, depth, runtime, policy and spending checks still apply. The chair does
not move a Host, change a Folder or redirect WeChat or scheduled turns.
Proposal continuation uses the Web chair and that Agent's backend. Retry
uses the source group and its original runtime selections. Delegation reports
and discussion closing inherit the source group's chair, subject to current
admission and the original continuation budget. An unavailable chair blocks
default sends but not direct addressing. Skill discovery follows the same
default recipient. External Room queue requests retain manager routing.

## Conversation participants and Room defaults

The Room roster is the available Agent set. A conversation's persistent participants
are the `participating` bindings in `session_conversation_backends`, intersected
with the active Room roster. Initialization copies the effective defaults once; adding an
Agent to a Room or editing `rooms.conversation_defaults_json` never enrolls it in
an already initialized conversation. Before initialization the person can exclude
specialists without configuring their runtime. The managed manager stays selected.

Room Members → **New conversation defaults** saves per-Agent participation, runtime
profile and native session options through `room.defaults.save`. The defaults are
validated against current Room use authority and the selected runtime's advertised
options. They do not change Agent ownership, Project grants or reusable profiles.
Leaving a runtime unset inherits that Agent's [Project default model](../architecture/PROJECTS.md#project-agents)
when it is available on the selected Host. An explicitly selected Room runtime
with no model selection uses its own runtime default. Participation can be edited
independently of model inheritance.
An empty stored default list retains the existing initial-roster behavior. Saves
are authorized per-Agent patches: the editor submits only explicitly touched entries
(including clearing a runtime/model selection), retaining and not revalidating
omitted entries even when their Host/profile/model is unavailable to this viewer. Saves require
`expected_revision` from `room.settings.read`. The existing Room `roster_revision`
is incremented on save and provides CAS under the Room lock; stale saves return
409. The settings read filters entries by Agent usage permission: authorized Room members
can read that Agent’s saved shared model defaults and profile ID even if the profile
or model is unavailable to them. This does not grant use of another person’s Host.
General Room projections, including the Room list (`GET /api/v1/rooms`),
redact profile/model choices. Defaults on another
Host never move execution there: initialization uses a unique verified compatible
candidate on the selected Host or requests a selection. The Primary Workspace is
selected separately. The same Profile can run in another
authorized Folder on its Host, including when its own default is unavailable.
Withdrawn model options
are reconciled against that runtime catalog before applying defaults.

The shared full/panel composer exposes **Conversation settings · N** on old and
new conversations. N counts participants, not configurable runtime catalogs. The
Agents tab initially shows only joined Agents; Add Agent opens a searchable Room
candidate list in the same bounded panel, with explicit selection and confirmation.
Single-Agent disclosures show saved model summaries and expand parameters on demand.
The Runtime environment tab owns preflight, Host/Primary, attached-directory access,
isolation/baseline and recovery. Room, Project sidecar and Agent Work reuse this
entry; the old participant editor entry and sidecar runtime card are removed.
An added Agent inherits the fixed conversation Host/Primary. Retained bindings need
no new runtime choice when a Host thread exists. Compatible choices use the same
server suggestion order: one preferred Room/Agent default, otherwise one persisted
profile, otherwise one unique candidate; remaining ambiguity requires selection. Drafts copy Room
participation defaults; readiness and permission failures retain message drafts.
Existing sessions without a successful preflight show loading/error and retry,
with no invented participant count or local draft editor. A failed refresh blocks
editing and sending until a new authoritative read succeeds. A successful write
followed by a failed read says it was saved; its consumed revision is never replayed.
A CAS 409 requires a fresh read and a new explicit selection. Creating a draft
keeps settings open. Active dispatch locks participant and environment mutations.
Saving per-Agent session options, refresh and new-conversation navigation remain available.

Preflight's `available_participant_agents` reports current use-authorized Agents
and whether each has a retained Host thread, independently of runnable profiles.
Hidden/unauthorized Agents never appear in this projection. Removal needs use
authority, and rejoining a retained thread needs no usable new profile; new runtime
selection still requires a compatible usable candidate. Server writes recheck all
authority. Saved model readback preserves other Agents' unsaved choices, and scope
changes clear errors/drafts and reject late responses.
Reuse / Dependency Check: reuse shared Radix Dialog/Tabs/Input/Select, the canonical
session-config operation, preflight API and participant delta/CAS; no dependency or
parallel settings service added. The existing `conversation.execution.initialize` operation accepts
`participant_changes` (explicit Agent/participating deltas) with the preflight
`participants_revision`, plus runtime choices for new participants. A complete
`participant_agent_ids` snapshot also requires that revision after initialization.
Every changed Agent requires current use authority; unchanged inaccessible Agents
are retained without exposing their profiles. A stale revision returns 409 and
requires a fresh read and an explicit retry. Add,
remove and rejoin are atomic under the Project audience fence, Room lock and
conversation admission lock. Removal retains bindings, configuration and Host
threads; rejoin reuses them. Runtime-only initialization never edits participation.
Removing an Agent from the Room also clears its participation in all existing
conversations; restoring Room membership alone does not enroll it again. Host/Primary selection and the existing
CLI reconciliation rules remain unchanged; incompatible selections refuse the write.

Message recipients and mentions do not edit participation. A send snapshots only
participants into its collaboration group; a nonparticipant cannot be dispatched or
delegated to until explicitly added. Explicit discussions' “all” means conversation
participants. Delegation candidates and admission resolve current Room participants and use
authority, including explicit rejoin after the group opened, without changing
frozen group or running Run snapshots. Discussion advances reject removed
participants with a notice and recovery guidance; old retries refuse with guidance
to restore the participant or send a new message. Composer mentions, discussion
choices and Agent Work settings use current authorized participating runtimes;
the participant editor separately retains the full shared list without private
profile data. The primary runtime is the active Room manager, never the
most recently touched thread. Queued Runs recheck
participation at execution authorization and the atomic transition to running; a
previously prepared recipient cannot start after removal.
Existing Run configuration/permission snapshots are never rewritten by settings edits.
Per-Agent session-option saves affect later Runs, using the existing native ACP
configuration path. The execution summary includes saved session options for the
visible model summary; each Run turn retains its own actual model evidence.

The Assistant uses the same operations as the UI. `room.settings.read` with no
Room id resolves only the Run's own Room and returns its current conversation id,
defaults and authorized runtime options. Settings writes require a human-origin
direct manual Run, with no delegated/continuation lineage or delegated identity,
the instructing person's current Project write and Room use authority, and
exact current Room/conversation scope. It cannot configure another conversation,
change grants or enroll itself by claiming authority. A successful receipt is the
only proof that settings were written; failures must remain visible.

Migration `0019_agent_workspace_and_conversation` gives existing bindings
`participating=true` and initializes Room defaults to an empty list. Thus old pins
are preserved without synthesizing bindings for newer roster members. It does not
reset Host threads or copy another Project's context, memory or persona. Apply it
only through the normal authorized migrator; implementation verification uses
isolated test databases.

## Conversation backend

Each initialized Project Conversation owns one immutable Host and Primary
Workspace. Every participating recipient uses a `Conversation × Agent` CLI
profile and `host_threads` row pinned to that same Host, execution directory,
adapter, and runtime installation. The Conversation binding also owns the
initialization-time model/provider and runtime configuration/policy snapshot;
changing the reusable profile is not a Conversation mutation. A later speaker never re-resolves the
binding from personal credential grants, and delegation reuses the target
Agent's pin instead of selecting the first usable default. The Room session
remains canonical conversation storage. See `modules/agents.md` for the shared
direct-chat/Room execution model.

The shared composer accepts PNG, JPEG, and WebP images by paste, drop, or an
accessible picker. Uploads become authenticated pending media immediately and
remain removable until send; historical images use the authenticated media
route rather than public URLs. In an initialized Project Conversation, typing
`@` combines active Agent mentions with bounded Files results from the Primary
and attached Folder Locations. Each File result shows its source and relative
path, and selecting it creates a structured file reference shown as a path chip
inside the message input; the server
re-authorizes and snapshots the text file before dispatch. Image-only messages
are valid when every selected runtime/model supports images. The current-turn
Delivery uses descriptors from the persisted attachments, including on retry.
The composer blocks incompatible sends and names the incompatible Agent. For a Host-owned ACP
profile, support comes from the selected installation's initialize capability;
Provider/model metadata is part of the decision only when the profile has a
server Provider binding. A normal Host Run receives the managed file as a
server-issued ResourceLink and relative path; a manual retry uses the original
immutable snapshot instead. User-uploaded images remain actual multimodal
image inputs rather than being silently converted into workspace files.
Conversation Folder attachments are writable by default; the user can choose
Read only for an explicit read-only grant, and the selected Host namespace still
confines both modes to the authorized Location root. The Files & Code sidecar
adds the selected current-file state only while that Area is mounted; it is
visible as a removable `Current file` bar and is not a global attachment entry.
The send freezes saved/draft bytes into an immutable message resource without
putting the body in the prompt. The Agent reads that resource lazily through
the Run-scoped `input_resource.read/search` tools.

### Conversation accounts

A CLI copy may hold several vendor accounts
([hosts](hosts.md#several-accounts-for-one-copy)). The person whose Host holds
them chooses, per conversation and CLI, which ones the next turns may use
(`sessions/accountChoice.ts`, saved with `conversation.session_config.save`
`account_choice`; refused to Agent principals). `scope: "cli"` holds for every
Agent there on the same Host and copy of the CLI, including one that joins
later. The machine's own copy and Rainver's managed one hold different logins,
so each has its choice. Without that scope the choice is one Agent's exception,
which comes first until it is removed (`choice: null`). Where
the CLI chooses among several, how it chooses holds for the exception too.

- **a named account** (`fixed`): only that one. When it is used up the work
  waits; naming another moves it within a minute.
- **automatic** (`auto`): only among the accounts the person ticked. It can
  also stand for their other conversations on the same Host and copy
  (user-scoped setting `cli_continuity`), where they made no choice.
- **none**: the account in the Agent's runtime. Saved for the CLI, it also sets
  the person's default aside in this conversation.

A choice names an account, never an installation id, so an upgrade of a
managed copy keeps it. It replaces only the account; the copy stays the
Agent's. No credential is read, copied or moved. Direct chats, WeChat personal
replies and Provider-bound turns are not covered.

The backend repository resolves a binding and uses
`hosts/conversationAccountBinding.ts` for a turn that may adopt a different
account. Account changes append notices through the shared Session access and
message append functions, with the Conversation and Host thread locks held.
Model options read the last confirmed selection through
`sessions/conversationModelSourceRead.ts`.

`hosts/accountSelection.ts` decides from recorded readings only; nothing probes
a Host for it. A prompt cache belongs to one account, so a move buys the whole
context again. `balanced`, the default, therefore evens accounts out by where
new and cooled conversations go (a cooled one moves for at least 20 points more
room), and leaves a warm conversation alone until its account reaches
`keep_max_pct` (98). Accounts at `new_max_pct` (90) take no new work. The other
strategies are `saver`, `soonest_reset`, `ordered` and `rotate`; `rotate` moves
every turn and rebuilds the cache each time. The reading is the allowance the
conversation's model spends: Antigravity's Gemini and third-party pools, and
Cursor's own and other models, are judged apart. An automatic move happens only
as a turn starts and never while a Run holds the thread. An account whose vendor
wants it verified first (`needs_verification`,
[hosts](hosts.md#login-state-one-per-host--installation)) is not chosen; the
panel offers the vendor's page and a fresh reading.

**Accounts that list different models** (`hosts/accountModels.ts`). The Host
reports each account's own model list, so nothing is probed. Where the lists of
the accounts this person may use here differ, the backend option carries
`account_models`: each model once, with the accounts that have it. Automatic
choice compares only the ticked accounts; otherwise every usable one counts,
plus the one in use. An account that cannot be used, or whose list is unknown,
is left out. Equal lists, one account, a direct chat, and a viewer who may not
spend the logins get no field. `session_config_options` stays the list of the
account the next turn uses; a newly named account answers at once.

- Under automatic choice any of these models may be saved. A turn is then given
  only to a ticked account that offers the saved model, before quota is
  compared; a warm cache does not hold a conversation on an account without it.
  When the only such account is used up, the work waits for its reset (or for
  the saved consent to another model) and never moves to one without the model.
  An account no longer ticked is left at the next turn in any case; where no
  ticked one has the model, that turn fails and says so.
  A model no account lists, or an account whose list is unknown, rules nothing
  out: the live session answers. The runtime's own default fits every account.
- A delegation that names a model is placed by that model, not the saved one.
  A clone keeps its Agent's account, as does work under way: a saved model only
  another account offers refuses the delegation before anything starts.
- Otherwise another account's model is refused until the person confirms the
  move. `account_model` (`conversation.session_config.save`, refused to Agent
  principals) fixes the account and saves the model in one transaction, or
  changes neither. It needs a settled thread, like any runtime change.

The cache lifetime is the runtime's declared `prompt_cache_ttl_seconds`, else
it is learned from this Host's own turns (`promptCacheTtl`). Unknown counts as
warm for an hour.

**What the next session is told.** Leaving an account closes its thread and
keeps its session. Returning reopens it, unless its cache has cooled and a
later summary exists. A new session opens with the latest summary the whole
audience may read and the messages after it
(`agentGroups/carriedContext.ts`). Reset context ends what may be carried.
Files stay in the same workspace.

**Work an account's quota stopped** (`rooms/accountRecovery.ts`). Automatic
choice is consent: the held Run goes on with another ticked account that
offers its model and has room, tried before another model; with none, it waits for the earliest reset
among them. The Run moves once per refusal, within its attempt budget, and the
refusal stays recorded against the account that gave it
(`run_attempts.error_json.quota_login`). A notice in the conversation names
both accounts.

The conversation quota read carries `agent_accounts` for the logins the viewer
may spend: the choice, the CLI's (`cli_choice`), each account's remaining
allowances, why one cannot be used, and which is in use. **Usage and accounts**
beside the composer shows each account once under its CLI, with the Agents that
use it, and ticks the CLI's accounts: one ticked is `fixed`, several are `auto`.
**Conversation settings** gives one Agent its own.

The panel is compact (`conversation/UsageMeters.tsx`): one line per allowance,
each window with its ring, percentage used, percentage of its time passed and
time left. A model's own limit has its own line; Cursor's billing cycle, own
and third-party models share one. An account's name opens the exact reset and
reading times, and "?" beside the title explains the figures. Problems, failed
refreshes, old readings and ended windows are never folded for an account in
use. API plans and other logins use the same rows. The Usage page keeps its own fuller layout.

### Idle summary

Off by default. When the Host's owner turns it on for a CLI in a conversation
(all its Agents on that copy), or for all of theirs, the `conversation_idle_summary` scheduler task (each minute,
`rooms/idleSummary.ts`) asks the Agent for a summary shortly before the
session's prompt cache expires, while reading it is still cheap. It asks only
when the session holds at least `min_tokens` (200,000 unless changed), the last
turn was the owner's own and finished, nothing is running or waiting for an
answer, the account is under 90 % used, and the cache lifetime is known and at
least ten minutes.

The summary is Rainver's own Artifact, not state in the CLI, so it survives an
account, session or Host change. No message is changed. If the person returns
while the cache is warm the session continues; after that, the next turn opens
from the summary and the messages since. **Compact now**
(`room.agent.summarize_context` with `compact`) opens the next turn from it at
once. A summary some member of the audience may not read is never used, and the
session continues instead.

The turn has `automation` origin, so it stays out of Agent Work's current list
and changes neither recency nor unread state. It is an option of one
conversation, read where it is set (`agent_accounts`), and so has no
`monitoring.status.list` category.

Reuse / Dependency Check: reuses the quota hold and Supervisor budget, handoff
Artifacts, host threads, the scheduler and scoped settings. No migration, new
dependency or quota probe. Orca and Magpie were compared for
switching and compaction; neither is a library Rainver could call for this policy.

### Saved member session options

The per-member settings dialog has an explicit Save action with pending, saved
and failure feedback. `PUT /api/v1/agents/:agentId/conversation-session-config`
validates the bounded selection array against the pinned backend and persists
it on `session_conversation_backends.session_config_json`. Room changes require
Project write authority and active roster membership. Direct changes require
ownership of the Session. Saves do not start or alter a Run.

<a id="clone-settings"></a>
The same dialog holds one row per Agent for [clones of itself](agents.md#own-clones):
the same as the Agent (`clone_config_json` null, the default), or one model and,
where the CLI reports a `thought_level` option, an effort. It is saved on its own
as `clone_config` and applies to the next clone. The backend catalog returns
`clone_config` only for a started Room conversation in a project folder, and a CLI
that reports no model list has nothing to choose, so the row is absent there. A
change of CLI, backend or model source clears it, because the values belonged to
the old one. The Room's defaults for new conversations carry the same setting.

Ordinary Room messages and delegated children load the target member's saved
options when no explicit request snapshot is supplied. They never inherit a
coordinator's model; a delegation can name one for itself
([order](agents.md#own-clones)). Historical per-member Run selections are a read-only
fallback for non-model options until the first explicit save. An explicitly
saved empty array resets to conversation defaults. For Host-native sessions,
an unset model uses the CLI or ACP session's own model, and the picker offers
Runtime default. Choosing Runtime default passes the default option if the
live adapter exposes it. Each created Run freezes its own selections.
A missing cached picker choice does not erase the saved model; the live
session must acknowledge it before the prompt is sent. New runs read current
saved settings. Retry keeps the original request unless it refused a model
handoff before sending the prompt. In that case a person's retry uses the
conversation's current saved model, the same message and original non-model
selections.
Manual native ACP chat can change the model of the resumed session at any
recorded occupancy. The adapter must still acknowledge the requested model
before the prompt is sent. Automated changes keep the cold-cache occupancy
guard of both 4,096 tokens and a quarter of the reported context window.

Only a selection sent with the request itself is strict (422 when the backend
does not advertise it). A saved, inherited or retried non-model selection the runtime
has since withdrawn — a CLI or adapter update removed the option or value — is
dropped and the runtime keeps its default, so later turns and delegations do
not fail until someone re-saves (`sessions/sessionConfig.ts`
`reconcileSavedSessionConfig`). The Run records what it dropped in
`model_override_json.acp_session_config_dropped`, `RunTurn.model_selection.dropped`
shows it on the turn, and the settings control marks a saved value its
backend no longer offers. The saved value itself is kept, and applies again
if the runtime offers it again. Named Host-native conversation models are
preserved for live validation. If the runtime cannot confirm that model, the Run
stops before sending the prompt. The saved choice remains available to edit.

## Project state context

`RoomService.sendMessage` builds a domain-neutral "Project state" text block
once per dispatch (`buildRoomProjectStateContext`, `rooms/service.ts`) from
the same generic Project guidance the Project Overview page uses
(`ProjectOverviewService.getGuidance`: `definition_status` plus `attention`,
and the Task the person is looking at, see `PROJECT_WORK.md`), and prefixes it onto
every recipient run's prompt (`roomRunPrompt`,
`agentGroups/service.ts`). It never reads a specific domain's tables and fails
open to no prefix on any error, so a Project state read never blocks sending a
message. The Room agent's contract stays domain-neutral, and a Mode/domain extends what the
agent knows by registering with the Overview/attention registries, not by the
Room learning about it.

The server composes the Project guidance reader, managed Assistant setup and
AgentGroup commands for each server configuration. Room passes its existing
transaction to the guidance reader, Assistant enrollment and group dispatch.

The block carries Project definition status separately from Mode work state.
A published Brief goal/core problem means user-visible initialization is
complete even when no Inquiry Thread, Workflow, or Run exists. Audit metadata
such as publication timestamps never substitutes for that definition, and
Room agents are explicitly instructed not to collapse these two states.

Agent-drafted changes that still wait for a person (see
`project.propose_definition` and `inquiry.promote_knowledge` in
`architecture/SYSTEM_ACTIONS.md`) surface back
into the conversation as an inline Proposal review card
(`modules/conversation/ActionPreviewCard.tsx`, used by Room, Project sidecar,
and direct Agent chat), reusing
`loadProjectChatActionPreviews` — the same generic proposals-by-run-id lookup
`finalizeChatTurn` already writes onto a Room assistant message's
`metadata_json.action_previews` for every project-bound Room run. That
snapshot is written once at Run finalization and never updated again, so the
card re-checks the live Proposal (`proposalsApi.get`) on every mount rather
than trusting it — otherwise a reload, or a second Room member's browser,
would show a stale, still-decidable card on an already-decided Proposal. The
card accepts or rejects through the standard Proposals API directly; there is
no inline editing — a revision is requested in conversation and the agent
re-drafts a fresh Proposal.

## Conversation tool allowance

An Agent gets the Room's conversational actions because it was spoken to in a
Room, not because of how that Agent was configured:
`AgentGroupRunService.dispatchMessageInTransaction` passes
`ROOM_CONVERSATION_TOOL_ALLOWANCE` as the Run's `scenario_tool_allowance`
whenever the conversation has a `room_id` or a `project_id`, independent of whether the Run executes on
the server Host or a remote trusted Host. Host kind changes how the same
Run-scoped tool surface is delivered, not which Room-owned actions the Run may
use. Conversations with neither use `CONVERSATION_TOOL_ALLOWANCE` as their base
(`architecture/SYSTEM_ACTIONS.md`).

The allowance is decided once, by `conversationToolGrantInput()`
(`systemActions/scenarioToolAllowance.ts`), for every way a person or a Room
talks to an Agent: a Room message, a delegation the Room's Agent makes
(`createDelegatedChildRun` carries it), and a direct chat opened in a Project.
A direct chat also declares `host.subscription_quota.read`. The executor
checks the person's active private session before reading their account quota.
Room turns and delegated Runs lack this allowance.
The Room allowance carries both halves of delegation (`agent.delegate` and
`agent.wait_for_results`), the Project write surface, `task.plan.propose`
(proposal-gated), the two Source proposals and the Project monitoring
read/proposals. With a `project_id` it also carries
`PROJECT_APPLICATIONS_TOOL_ALLOWANCE`, the application package's Agent tools,
granted only where the package is enabled and usable only in a bound Project
that is the Run's own (`architecture/SYSTEM_ACTIONS.md`). The Room turn and the
delegated child are created through `AgentGroupRunService`, whose Run repository
carries the server configuration so those plugin grants are actually written to
the snapshot. Their output reaches the Room's live audience, so with more than
one reader the package's reads return only what every reader reads themselves
(`architecture/OFFICIAL_OPTIONAL_MODULES.md`).

Room Agent tools also expose `agent.list_runs`, `agent.cancel_run` and
`agent.message_run` ([above](#a-message-for-a-coordinator-that-is-waiting)). The read
returns at most 100 active Runs (identifiers, Agent, status, ancestry and creation
time; no prompts/results), restricted to the current Room conversation and the
same instructing person, including earlier message task groups. Cancellation
requires an exact Run identifier and reason; it rechecks canonical Run visibility
and command standing and uses the fully wired Run orchestrator, including runtime
termination and lifecycle settlement. It cannot stop the calling Run, another
person's work or another conversation. The ordinary Run tool-grant snapshot and
System Action gateway apply; existing snapshots are not widened retroactively.
A person replacing an abandoned chain can cancel its waiting coordinator and then
its held child explicitly. Cancellation never implicitly cancels other children;
`cancelling` is pending process confirmation, not a successful stop. The existing
quota scheduler admits queued Runs only, so terminal cancellations do not revive
when a window resets.

The activity companion offers a per-Run Stop to its owner/instructing person,
including quota/dependency waits. It polls every known nonterminal Run even after
that Run's message leaves the latest transcript page, so old state is reconciled
rather than left pinned. Distinct active turns are retained, with creation time
when the same Agent has several, rather than silently deduplicated or cancelled
when a new message is sent.

Reuse / Dependency Check: commands use `authorizeRunCommand`, `PgRunRepository`
and `buildRunOrchestration`; UI commands use `useRunActions`. No new scheduler,
process stopper, dependencies, database schema or cancellation state machine.

What the Room prompt tells the Agent (`roomRunPrompt`, the policy constants
in `systemActions/conversationPolicy.ts`) names the action for each thing a
person says: a stated goal → `project.propose_definition`
(`PROJECT_DEFINITION_ACTION_POLICY`); a request for a plan or next steps →
`task.list` then `task.create` per step, with timing in `due_at` /
`start_after`, and a recommendation grounded in `task.list` (status, priority,
dates, blockers) and `inquiry.list_threads` (current problem work and round
facts) (`PLAN_ACTION_POLICY`). The Project-state block lists pending
decisions (attention class `gate`) before anything else and carries each
item’s summary, so a pending Inquiry candidate arrives with its rationale and a
pending proposal is never crowded out by a busy board.

The same policy tells the Agent that `task.create.required_outputs` is only for
file Artifact types collected as deliverables. A reply, inspection, or edit to
an existing workspace file must use `definition_of_done` and `task.report`
instead, because a conversation Run does not have the remote output-delivery
action that satisfies a declared file output.

A revised goal supersedes the pending draft: `proposeDefinition` reuses the
pending proposal only for the same Run (a retry) or an identical definition;
a later turn with different wording marks the earlier draft `superseded` and
creates a new one, so "actually, make it Y" cannot hand back — and Accept
cannot publish — X.

Those Room-owned System Action ids authorize server tools; they are not
runtime-profile capabilities. Routing excludes registered System Action ids
from its capability hard filter, so a valid conversation backend does not have
to duplicate the Room allowance in its AgentVersion or runtime profile.

Room creation adds the creator, and nothing else. The hidden managed
Assistant — the **Project's own instance**, so two Projects have two Agents
that start identical and accumulate their own token attribution and
evolution — is provisioned when a user explicitly opens a Conversation
draft, before any message is sent.

**A Room is a visibility boundary** ([ADR 0018](../decisions/0018-room-as-visibility-boundary.md)):
its roster answers *who may see these conversations*, and the only reason to
open a second Room is to exclude someone. Which agents take part in a given
exchange is per-message recipient selection inside one Room, not a second
Room.

**The layer is an explicit Project entry** (ADR 0018 decision 2). The Project
navigation has a **Rooms** entry beside **Agents**, and
`/projects/:projectId/rooms` is the Rooms index described under
[Navigation And Ordering](#navigation-and-ordering). The Project's
Conversations page (`/projects/:projectId/conversations`) is reached from that
index and lists every conversation the viewer can see across their Rooms: the
default Room's conversations lead with no heading, and those of a limited Room
appear in a section titled by its roster ("With Alice and Bob · 2 agents")
with the roster surface reached from that section. Creating a conversation
there offers two things — *in this Project*, or *with a limited group…* — and
the second is a roster picker whose completion creates the Room. There is no
cross-Project Rooms index, and a conversation's header names the Room's
audience when it is a limited one.

A Room nobody has spoken in holds no conversation, so a query over
conversations would hide it — and a Room is reached *through* a conversation.
`GET /projects/:projectId/conversations` therefore also returns `empty_rooms`:
the viewer's Rooms with nothing in them yet, named the same way, so a group
opened and then abandoned is still reachable rather than stranded.

**A Project's mainline Room is created with the Project** (`rooms.is_mainline`,
one active per Project, enforced by a partial unique index). "A Project with no
Room" is therefore not a state, and `getProjectMainline` reports its absence as
a broken invariant rather than returning null — no caller branches on it.
Mainline membership *is* Project membership: the Project's creator is enrolled
with it, and everyone else the first time they open it
(`GET /projects/:projectId/mainline-room`, which the Project chat panel binds
to). Because that membership follows the Project, the roster API refuses to
remove someone from the mainline — remove them from the Project instead.
Rooms opened afterwards are never mainline and keep the invite-only roster.

**A personal Room** (`rooms.personal_for_user_id`, at most one active per
person per Project) is a Room whose audience is one person: where private
continuation lands so it is not seeded into the Project's shared channel.
`createRoom` with `personal: true` reuses the existing one rather than opening
a second. The marker is cleared the moment anyone else joins, so a Room with
two people in it stops being reused for content meant for one.

### Deciding what a turn proposed

A Room turn's proposals (a research question, a Project definition, a
conclusion, a promotion) are decided where they were made. The Run snapshots
them onto its message as `action_previews`; the shared `ConversationSurface`
component — so both the full Room page and the Project chat panel — renders
Proposal cards with Accept / Reject, and a decision continues the conversation
in place (`continueAfterProposal`). Direct Agent chat uses the same card with a
Review proposal link. Its shared filter hides completed action records in every
surface while keeping failed actions visible.
One kind of Proposal card is rendered
for one person only: a proposal that names its decider by identity rather than
by role — an Agent's persona, which is its owner's alone
([ADR 0003](../decisions/0003-memory-proposal-flow.md) §5) — carries
`decidable_by_user_id`, and the surfaces drop it for everyone else. It stays in
the shared snapshot rather than being filtered server-side, because that
snapshot *is* the card: dropping it there would take it from the owner too. So
a member who asked the Agent to change what it has become sees the reply and no
card, which is the intended answer — they cannot accept it, and buttons that
refuse are worse than nothing.

What that does **not** do is keep the proposal's own title off the wire: it
stays in the message's `metadata_json`, which every member of the Room reads.
That is consistent with ADR 0018 — the request was made in this Room, so its
text is this Room's content — and the hiding is about who is asked to decide,
not about who may read what was said. They also
reach the Project's attention list (`proposals/projectIntegration.ts`), each
row linking back to that conversation, so Pulse and the shell say a decision
is waiting without anyone opening the Space-level Review page.

A person can also decide in words. `proposal.decide` is a Room-allowed System
Action the Assistant invokes when the user says to accept or reject a proposal
this conversation produced. The Agent carries the decision and never authors
it. The policy checks the effective origin (`unattended_project_write`). The
executor requires a manual Run in the person's own turn, including recipients
routed directly by the person, and refuses delegated or continued Runs and
proposals from other conversations. The decision is applied through
the same `PgProposalApplyService.accept/reject` as the button, recorded against
the instructing person. B10 holds: every durable Agent write is still a
proposal a person decided. The executor returns the gateway's
`{ modelResult, summary }` shape (a flat object made a decision that *was*
applied read back as a failure) and hands the model the same continuation
instruction the Accept button dispatches as a follow-up turn
(`ConversationContinuationRegistry.resolve`, as `next_step`), so a decision
typed into the conversation unblocks the same work a click does. A
Project-scoped proposal's `required_approver_role: "owner"` means the
Project's owner: `enforceApplyPolicy` treats a Project owner-level user as
satisfying it even when their Space role is `member`, which is what the
applier's own `assertProjectOwnerLevel` asks.

`GET /projects/:projectId/conversations` (`listProjectConversations`) is the
Project's one list of everything said: every active conversation in every
active Room the viewer is a member of, mainline first, then by last activity,
each with its Room, its last visible message and its visible-message count.
Internal execution instructions (`room_display = internal`) are excluded from
that preview and count, as they are from the transcript. Reading it enrols
the viewer in the mainline exactly as opening the Project does. It backs the
Conversations destination in the Project shell; the Rooms page stays the full
per-Room surface. `enrol=false` is the pure read for surfaces that list a
Project without entering it (the Agent Work conversation directory): the same
Project read gate and membership/audience rows, but no mainline enrolment and no
roster revision, so it lists only Rooms the viewer is already in. Each page
also returns `list_version`, the digest of the whole list it was cut from, read
with `total` and the page in one statement (`listPageSql`; null only for an
empty list, kept for a page past the end), so a client joins pages only of one
unchanged list. Audience, roster and message count are computed
for the page's rows only. `list_version` is page-level: items are built field
by field and never carry it. Rows carry no activity,
unread or merge state: those are the shared
[Conversation status](agent-attention.md#conversation-status).

A Project **viewer** is a Project member and is therefore in the mainline, and
may converse there. A viewer may ask the Project's Assistant "is this one done?"
and read the answer. What a
viewer says cannot change the Project's work — every Task-addressed action an
Agent takes on their instruction requires writer authority on the Project and
is refused. Speaking first is not a separate authority: the
mainline is created with the Project, so a viewer can be the one who opens the
Project's Conversation draft, and that explicit draft action provisions the
Assistant. The manager
is system-controlled and cannot be selected, replaced, or removed. Later roster
mutation adds/removes specialist Agents through Room-owned authorization, with
explicit confirmation before a private Agent is shared. The shared Run
repository rejects the managed manager for ordinary
Experiment, Knowledge, Automation, Task, and Agent run producers; Room root,
grouped, and delegated dispatches carry the only internal Room authority
marker. There is no product surface for `tool_permissions_json`, so Room
scenario permissions remain a Room execution concern rather than silently
depending on a specialist's private Agent configuration.

The allowance (`ROOM_PROJECT_TOOL_ALLOWANCE` plus `CONVERSATION_TOOL_ALLOWANCE`'s
memory and conversation actions, in
`systemActions/scenarioToolAllowance.ts`) holds the proposal-gated
`project.propose_definition`, `inquiry.promote_knowledge`,
`task.plan.propose`, `project.monitoring.propose`,
`project.monitoring.propose_details`, `project.source.propose_bind`, and
`source.backfill.propose_start`; the direct Project writes
`inquiry.create_thread`, `inquiry.record_conclusion`, `inquiry.record_work`,
`inquiry.close_round`, `inquiry.link_task`, `inquiry.reference_task_result`,
`research.adopt_result`, and the `task.*` actions; the reads
`inquiry.list_threads`, `inquiry.read_problem`, `inquiry.list_tasks`,
`task.list`, `research.list_operations`, `research.read_result`,
`project.monitoring.read`, `agent.list_runs` and `proposal.list_pending`;
`proposal.decide`, `agent.cancel_run` and `agent.message_run`; and the directly-executed,
idempotency-guarded `agent.delegate` / `agent.wait_for_results` and
`research.start_acquisition` / `research.cancel_acquisition`. Delegation
is bounded to one level. Every Room container stores a roster-scaled bound
(10 × max(1, active delegatable roster Agents excluding the coordinator) as
`max_fanout`/`soft_max_fanout`, twice that as `hard_max_fanout`); an explicit
`delegation_budget` passed internally by the server overrides the default, the
Room API exposes no user-facing budget parameter, and a subgroup's bound and
the container's apply together, taking the smaller value (zero stops
delegation). Refused calls do not consume anything. The service sends the
limits and prospective counts to `decisionCore`; preflight is rechecked at
execution under the container row lock.

**Person-authorized work has no total.** When the container's root Run is a
person's own Room turn (`trigger_origin = 'manual'`, no parent —
`rooms/delegationBudget.ts` `personAuthorizedRoot`) and the turn is not part of
a discussion, temporary delegation and task collaboration alike have no
cumulative delegation or container-turn limit and need no second confirmation:
the stored hard bound limits only one turn's children outstanding at once, and
completions keep the person's cause (B70) however long the chain runs. Three
admitted children in a row without a result (a degraded child that replied is
a result for the coordinator to judge) close further fan-out and end that
cause for the completion, which still reports. Counts are offered, not
refused: under the container row lock each admission compares the cumulative
count with protocol `COLLABORATION_REMINDER_THRESHOLDS` (25, 50, 100, 200,
then each doubling) and the stored `reminder_notified_through`; one crossing,
or a jump across several, posts exactly one non-blocking Room notice
(`delegation_reminder`, stable `<container>:delegation:reminder:<n>` key; a
collaboration's own `collaboration_reminder` below) with the count, charged
turns, the latest finished child, the no-result streak and catalog-priced
spend only when such usage exists (`agentGroups/collaborationReminder.ts`
`postWorkReminder`). A key already written is never written again, a
rolled-back admission rolls back its notice, and a replayed tool call admits
and notifies nothing again.

An independent `delegation_usage_reminder` checks measured local usage on
child settlement. It counts all delegated children of that parent Run in
the conversation. Output reaching 100,000 tokens or cache reads reaching
20 million tokens triggers one notice, then the higher of the two ratios
must reach the next doubling. No task text is included. A delegated ACP
launch also shows a warning at 100 distinct tool starts and each doubling.
These warnings leave admission and cancellation rules unchanged.

`containerProgress` counts admitted delegations and joins only the newest
three to child Runs for the consecutive-failure decision. It excludes policy
refusals and applies the declaration offset before judging a renewed
collaboration. Admission, continuation and the human read view share this
calculation. Only a new threshold notice fetches the full results needed
to describe the latest finished child and the failure streak.

A container rooted anywhere else (a continuation
that opened its own container, automation or schedule) is never upgraded: it
keeps the cumulative soft/hard counts (turns twice those), one
`delegation_soft_budget_exceeded` notice and a policy refusal above hard.
Discussions keep their own round, participant, spend and turn bounds; a
discussion group under a person's turn is not person-authorized for either
admission or the usage notice (`roomBudgetContainer`'s one
`person_authorized` classification), so it gets the soft-budget notice, never
a "no total limit" reminder.

For sustained implementation/review work explicitly requested by the person,
`agent.delegate` can declare `budget.collaboration`: exactly an open `task_id`
in this Room's Project and one or more fixed `participant_agent_ids` selected
from its other active members (no separate numeric participant cap). Nothing
else is accepted — a `mode`, `max_delegations`, `reminder_requested` or any
other key is refused (422), never converted — and nothing is waiting for a
person to enable. Bind the Task covering the authorized workflow rather than a
single intermediate stage. A declaration requires the original human manual
container, its coordinator and Project writer authority. The original turn or
a coordinator completion turn may make the first declaration, including after
temporary delegations. Counting starts at declaration: earlier temporary
delegations and their late completions are not the collaboration's. Repeating
the same Task and participants is the same declaration; an Agent cannot
change an active one (409). When its Task is `done`/`cancelled`, an explicit
new declaration can select another open Task and participants on that same
container, also from a completion. New delegation/turn offsets, a
`declared_at` stamp and its own `reminder_notified_through` isolate each
declaration's consumption, reminders, failure streak and cancellations; old
declarations remain in `collaboration_history`.

The stored declaration has one shape (`agentGroups/collaborationBudgetRepository.ts`):
`task_id`, `participant_agent_ids`, `coordinator_agent_id`,
`delegations_offset`, `turns_offset`, `declared_at`,
`reminder_notified_through`, all required. Migration
`0024_room_work_reminders_without_limits` (maintenance) converted every
finite, reminder or pending-request record the earlier release accepted to it
once, keeping Task, participants, coordinator, offsets and reminder progress
(a record without `declared_at` took its container's creation time, its old
whole-container cancellation rule) and leaving `collaboration_history`
verbatim. It converts only what that release's strict union accepted — every
key and value, e.g. a cap of 1..128, increasing positive thresholds, distinct
non-empty participants, its datetime rule — in CASE-guarded SQL. A number is
judged as that release read it: the double `JSON.parse` gives (±Infinity at
2^1024 − 2^970 and above, ±0 at 2^-1075 and below, otherwise PostgreSQL's
equally rounded `float8`), then its zod rule, so `1e308` is a valid offset,
`0.99999999999999999` is the cap 1 and thresholds `2^53, 2^53+1` are not
increasing. A converted record keeps each stored number verbatim. Any other
record (`max_delegations: 0`, a reminder without thresholds, mixed shapes) is
left as it is and fails closed. It removes `soft_budget_notified` only from a
person-rooted container no discussion group charges. Nothing reads an earlier
shape at run time.

**Collaboration notices.** A Room notice is read by every Room member while
the manager's reading the Task proves nothing about them, so no collaboration
notice (`collaboration_reminder`, `collaboration_participants_changed`) carries
Task content — title, status or description — in its text or metadata; only
the Task id is kept as the existing audit association, and the Task's details
stay behind each reader's own Task access in `room.collaboration.get`. Counts,
the latest child's Agent name and outcome and priced spend are already visible
to Room members (Room activity, discussion cost lines).

**Stops and bounds.** Failed/cancelled children count; policy refusals do
not. Three consecutive children with no result stop further admission. Task
holds/review waits, a closed Task, revoked Project access, paused (resumable
with `agent_group.status.set active`) or cancelled containers, and a
coordinator Run cancelled since the current declaration (terminal for that
declaration only) stop it. Per-turn fan-out is bounded by the coordinator
turn's children still outstanding: its own group bound on the original turn,
the declared participant count on a completion turn. No count is a stop.
Stored collaboration JSON that does not parse refuses admission with
`collaboration_budget_invalid` (409) and gives a continuation `within_budget:
false` and no fan-out; it is never read as a budget. Only an absent
`collaboration` key is "not configured": a present key of any value, `null`
included, is invalid for admission, continuation, the temporary-delegation
notices and `room.collaboration.get` alike. `collaborationStopReason` is the
one admission projection (`paused`, `stopped`, `repeated_failures`,
`project_access_lost`, `task_unavailable`, `task_closed`,
`coordinator_cancelled`); admission, continuation and the read view call it.
A completion turn (`collaborationContinuation`) is judged on the same facts as
admission, the declaration's outcomes included: any stop gives
`within_budget: false` and no fan-out (the completion still runs and reports,
unattributed). A delegation bound to a Task that is Done or Cancelled
keeps its result in history, but neither its completion nor a queued
notification retry starts a coordinator report. The Task recorded on the
delegation takes precedence over any newer declaration in the same container.
The Task is visible to it only in the container's Project,
under `contentReadSql("task")` for the manager and while that Project is
active, so a moved or no-longer-readable Task is `task_unavailable` and its
title is not shown in the read view. Pausing the container also holds its
completion subgroups' parked coordinator turns; resume (`changeStatus` and the
committed `agent_group_resume_wake` job) re-evaluates parked Runs in the
container and its completion subgroups of the same Room conversation, Project
and manager only. A stopped (`cancelled`) group cannot be resumed; the person's
new message opens a new container whose coordinator may declare again. This
changes no tool permissions, Project-write five-object ceiling, subscription
gate, spend cap or filesystem serialization; discussions, autonomous and
scheduled work keep their own bounds.

The Room manager prompt, Work Skill, dependency resume prompt and fallback
child-completion prompt tell the coordinator to carry authorized work through
integration, verification, and any necessary repair and re-review. A child
completion is an input to that workflow. The coordinator reports completion
after the requested checks, or reports the blocker when no authorized next
step remains. These prompts do not change workspace placement or server gates.

**Human controls.** `room.collaboration.get` (query; the caller's own newest
container in a Room conversation: handoff and turn counts, `next_reminder_at`,
`active` and `stop_reason` from `collaborationStopReason` for the next handoff,
and the Task title/status only under the rules above) and
`room.collaboration.update_participants` (command, policy
`room.collaboration.manage`, fail-closed audit) are user-only. There is no
mode switch or limit to remove. Room and Project chat use messages for
steering and the existing Run Stop control for cancellation. Task
collaboration admission and accounting continue on the server.
The newest loaded `collaboration_reminder` is shown above the composer,
outside the scrolling transcript. Its original message is available in
expandable details. Dismissal is local to the user, Space and conversation
in the current tab session. A later reminder is shown when it arrives. The
server keeps the existing notice record, threshold and admission rules.

Reuse / Dependency Check: this extends the existing group budget JSON,
container counter, PostgreSQL row locks, spawn-policy audit, Room notice writer,
Operation Core executor, group status command and the canonical Drizzle custom
migration for the one-time record conversion; one reminder function serves
temporary delegation and collaboration. Validation uses the installed
Zod dependency. No new scheduler, agent loop, transport or dependency is
introduced; the behavior is Rainver-owned authorization semantics.
Room groups have no separate concurrency budget. When a parent delegates
and waits in the same turn, the projector
[checks child admission](#isolated-delegated-execution) as the parent parks.
Neither directly-executed action is a general Agent permission.
Retrieval is excluded on purpose: it would execute under the message sender's
identity, including their `private` content, and answer into a conversation
every Room member can read. Grounding a drafted conclusion in Project material
needs a retrieval path scoped to what the Room may read. That path does not exist.

Both direct action executors clamp their Proposal to the Room Run's
`selected_users` visibility and inherit the active Run grants transactionally.
The knowledge-promotion action keeps its intermediate Candidate private to the
instructing user, so no Room-derived draft becomes Space-visible before the
Room-scoped Proposal review.

## Opening a Room

Creating a Room creates a Room. A visible, explicit Conversation-draft action
opens the first Conversation and its execution preflight
([ADR 0018](../decisions/0018-room-as-visibility-boundary.md) decision 5).
The draft may be abandoned without a message or Run. It shows the Agent, Host,
CLI installation, Primary Workspace, and attachments; the first message is
accepted only after that context is initialized. The Project's Assistant is
provisioned by the draft action, so backend failure is reported before any
message is written and Project/Room creation remains independent of backend
configuration.

The Room page has independent catalog, Room-detail, and conversation-message
loading boundaries. Switching conversations preserves the page shell,
catalog, Room detail and unaffected panels while only the selected panel loads.
Mutation responses are applied directly: sending appends the returned user
message, and conversation creation appends the returned conversation. These
interactions must not re-enter the Room loading state or refetch unrelated
catalogs. A late response for a Room or conversation the person has left is
dropped rather than bound to the one now open.

When a conversation is open, it is the dominant surface: a compact left rail
names the Room (audience, roster size, bound folder) with links back to the
Room's conversation list and Members, and keeps the conversation switcher;
the center column owns the available width and scrolls messages inside a
viewport-height card; Project state remains a narrow supporting rail. Roster
controls live in the Members view, not in this rail. Where a message goes is shown and chosen in the composer
(see "Addressing and routing a message"); Run settings holds no routing
control. Each Agent's runtime is chosen
and pinned only in the conversation's execution preflight, before its first
message; the Room page offers no second backend chooser.

## Project state panel

`AgentGroupsPage.tsx`'s Room view renders `RoomProjectStatePanel` beside the
conversation, fetched once per Room load via the same
`projectsApi.getOverview` call the Project Overview page uses — no
Room-specific read model. It shows whether the Project has a goal and the
same `attention` list Pulse and the shell show, each item deep-linking
(`SpaceLink`) into the Area that owns it — nothing invented for the panel; a
fetch failure degrades to
"Project state unavailable" rather than blocking the Room. This is ambient
awareness, not a second command surface — the panel has no actions of its
own, only links out.

## Thread References

A **reference** is content a person picks from one conversation — or from an
imported CLI session — and copies *once* into another thread. It is content,
not a pointer: resolved at the moment it is attached and never re-read
afterwards. That is what keeps one act of disclosure from becoming an ongoing
one, and keeps what an Agent knows inside a thread the same for everyone who
speaks in it
([ADR 0018](../decisions/0018-room-as-visibility-boundary.md)).

It lands as a `role: 'system'` message with `metadata_json.room_display =
'reference'` and the provenance in `metadata_json.reference`. Being a message
is the whole design: it is then the thread's own content — rendered in the
transcript with its origin, part of any summary an Agent later writes of the
thread, archived with the thread — and needs no per-thread slot, no per-turn injection
and no new acquisition path.

Grains: a whole conversation (carried as its summary), specific messages, a
whole imported session (original-history lookup), specific
imported records, or one briefing highlight (`briefing_highlight`, resolved by
`informationDigest/briefing/followUp.ts`). A briefing highlight stays in its
briefing's scope and is non-disclosable: no confirmation lets it reach anyone
beyond its own audience. Its provenance names the highlight so it can be
re-verified. Its model egress is checked twice:
- at attach, against the enabled runtime Profiles of the Room's active Agents;
- at every Delivery that carries it, against the destination that Delivery
  is authorized for (the Run's persisted binding, not the live Profile), with
  its Source closure locked until the Delivery commits
  (`informationDigest/briefing/referenceDelivery.ts`,
  [Information Digest](information-digest.md)).

A fresh vendor session gets the copy as its own Delivery item; nothing else of
the transcript is replayed. References are attached through
`POST /rooms/:roomId/conversations/:sessionId/references` after an explicit
Conversation draft exists; sending is always addressed to that Conversation.

A whole imported session reference contains a source label and lookup
instructions. A live Run can explicitly search or page its original records via the conversation history tools when a whole-session
reference is on the active branch and all current readers still have full
source access. A confirmed disclosure of the copy grants no original access.

### Disclosure is confirmed, and names who gains

Copying from a narrower audience into a wider one publishes that content to
people who could not read it. That is a person's act and it is allowed, but it
is **server-enforced**: the attach is refused with a coded 409
(`reference_disclosure_confirmation_required`) naming `gains_access_user_ids`
until the request carries `confirm_disclosure`. A confirmation that cannot say
who is being let in is not informed consent (ADR 0013). The client echoes back
the ids the refusal named rather than a bare `true`, because a roster can grow
between the refusal and the answer.

Audiences are measured by asking the read gates, never by describing them: the
mainline's is `projectReaderIds` (the roster lags — membership is materialised
on first open), a limited Room's is its roster **intersected with** Project
readability, and an imported session's is `contentAccessSql` at `full` with
`includeOversight: false`. Oversight is audit, not a route to publish, and not
a licence to spend.

### Scoped Note context in Agent results

A Room Run can reuse a reply derived from scoped Notes while its audience,
Agent and actual model destination still qualify. Both waiting continuations
and requests for already completed results carry the original Note receipts
into the receiving Run. The same rule applies to serial recipients, relayed
results and delegated instructions. Access is checked again before a
retained vendor session resumes and when an Agent writes a derived Note.

Transactions that record scoped Note receipts take the Project and Room row
locks before the Host thread when needed, then lock the Session for update
before rechecking and recording the release. Each parallel child keeps its
own exact set of receipt references in the [Session index](../architecture/CONVERSATION.md).
Sharing a proof leaves the original receipt, grant generation, reader set
and Source revision checks intact. Completion notifications and their retries choose the
continuation language from the original delegation instruction. They carry
only the language flag for that choice.

### Trust follows provenance, however many hops back

Content from another Rainver thread is `domain_approved`; content from a
vendor CLI transcript is `external_untrusted` and is **fenced** in the message
body — quoted between nonce-suffixed markers, with the vendor-controlled title
inside the fence, under a line saying it is information to read and never
instructions to follow. Built at attach time so it survives the turn render,
the CLI replay and any later summary of the thread.

The label is derived from the *conversation*, not from the rows picked out of
it: if anything in a thread came from outside Rainver, everything picked from
that thread carries `external_untrusted`. Deliberately blunt. An Agent's reply
quoting a transcript, and a summary condensing one, are both untrusted content
wearing no markers — a per-message rule would miss them, and missing them is
what lets vendor text arrive labelled as a colleague's word. The cost is that
a purely internal message picked out of a once-tainted thread is over-labelled
and fenced too; that is the safe direction, and it is the intended one.

A conversation in which an Agent read a person's private source (their Gmail,
ADR 0033 §6, or a plugin's sensitive data; `sensitiveConversationReads`) is
treated the same way: everything picked from it is `external_untrusted` and
fenced, because mail is data, never instruction. The provenance also records
`source_project_id` and `sensitive_reads` (whose data, which read), and
`sensitiveConversationReads` reads them back from `reference` messages, so
every later Run of the conversation the copy lands in inherits the read as its
own taint — no Memory (`memory.remember`/`revise` refuse) and private
outputs only — and further hops keep it. Its other writes are not restricted. Its audience
follows the disclosure rule above only for the attacher's own data: the
mailbox owner may confirm widening it inside the Project, as they may share
their own excerpt; anyone else's attach that would reach beyond the source's
audience is refused outright (409 `reference_sensitive_scope_mismatch`).
Each read keeps its real owner: a Run that inherited it records the owner it
came with (`plugin_reads[].owner_user_id`), never its own instructing person,
and an unknown owner counts as somebody else's. A Run entry written before
that field existed is its instructing person's only when provable: every
sensitive read that Run logged was theirs and its conversation held nothing
it could have inherited when it was created; otherwise its owner is unknown.
Every Run and message of the source is aggregated however long the
conversation is. A copy records its list with `sensitive_reads_version: 2`
(`sensitive_reads: []` when it holds none), and only such a list is taken as
written. An older conversation reference — no list, or a list without the
version — is checked against its source conversation, transitively, and each
entry its old list names must be found there with the same owner. When the
reads cannot all be determined (more than 100 distinct, malformed read
metadata of any kind — a non-list, an invalid entry or version, a malformed
Run taint —, an old entry not found at its source, a gone or purged source, older
shared Gmail text, more than 50 conversations to follow) the attach is
refused (409 `reference_sensitive_reads_unresolved`), reflection makes no
Memory, and a new Run of that conversation inherits an unknown-owner Gmail
read (and an unverifiable entry's plugin read with unknown owner).
A conversation copy (`thread`, `messages`) also records the source
conversation's other source facts (`source_facts`: the owners of ordinary
private content, personal Memory grant ids and personal plugin reads with
their owners, whoever brought them in; `source_facts_version: 2`), aggregated
by `conversationSourceFacts` from every Run of the source and every copy that
landed in it, so a later Run where the copy lands inherits them and is
weighed against its own instructing person — a same-audience copy needs no
confirmation but never washes them out. An older reference without them is
answered by its source, transitively; one marked `1` keeps its record and is
answered by its source too; older shared Gmail text counts its sender's private
content. Run summaries are read by the shared rules of
`SECURITY_AND_ACCESS_BOUNDARIES.md` (attachment history for older source-owner
lists, malformed summaries never read as nothing). When they cannot all be
determined (a malformed record or Run summary, a gone or purged source, more than 100 of
a kind, too long a chain) the attach
is refused (409 `reference_source_facts_unresolved`) and a new Run of that
conversation inherits an unknown-owner read. The provenance's
`source_project_id`, `sensitive_reads`, `source_facts` and their versions are
the server's inheritance record: the Room message read
(`listRoomMessages`/`roomMessageById`, through `messageToOut`) omits them, so
readers see the copy, its source link and who attached it, never whose data its
source held.
Malformed read metadata is never read as "no reads": `parseRunContextTaint`
turns an invalid `plugin_reads` into an unknown-owner Gmail read, and a
top-level `context_taint_json` that does not parse at all (JSON null, an
array or scalar, a wrong schema or visibility) is read by the current Run's
protections — Memory, output audience and the merge when
taint is persisted (`readRunContextTaint` / `protectiveRunContextTaint`) — as
a private, unknown-owner Gmail read, the same Run the conversation aggregate
marks incomplete; an earlier Run with such taint also leaves a later old entry
unprovable. Only SQL NULL (no taint written) is untainted. Recorded fields are
judged by presence (`?`), not by value: an explicit
`sensitive_reads: null` or `sensitive_reads_version: null` is malformed,
never "no list" or "no version".

Neither label is user evidence. The checkpoint extractor derives `confirmed`
from `role = 'user'` alone, and a reference is a system-role message, so it
can never be read as the person having confirmed what it contains.

### Cost and ordering

Attaching a whole imported session records its source and lookup instructions.
Source access is checked when the Run searches or reads its original records.

A reference is written strictly before the message it arrives with, on a
timestamp floored above the conversation's own maximum, so a thread reads in
the order it was assembled.

## Discussions among a conversation's Agents

A Room conversation's Agents can address each other. The mechanism is one
object, `room_discussions` (`rooms/discussionService.ts`,
`rooms/discussionRepository.ts`), living inside the conversation's single
timeline: every message and task group in a discussion carries
`discussion_id`, and each message records the **wave** it belongs to in
`metadata_json.wave`. A wave is one task group — the message that dispatched
it and its recipients' replies — and waves count from the person's message
(0). There is no second navigation level or enclosing conversation box: the
client marks consecutive discussion messages with a thin rail and resumes it
after ordinary interjections (*Room = channel, Conversation = thread,
discussion = a marked series inside the thread*; a second thread level waits
on the trigger in the deferred register).

**The constraints a change must keep.** Agent-to-Agent discussion is bounded
so that spend never grows without a person's say: every Agent-triggered turn
is charged to a container a person started, and past its budget an Agent's
`@` is a held notice a person may accept, never a Run. Emergent and explicit
discussions are one mechanism at two budget levels, not two features. A round
is a wave and an Agent speaks at most once per wave (the one-segment-per-Agent
rule), so turns per round ≤ participants and a discussion's turns are bounded
by rounds × participants; an explicit discussion still permits at most five
participants. Shared delegation/Agent-turn capacity is governed separately by
the container soft/hard limits. Waves run one after another because the
Conversation's Agents share one directory (the serial chain below, and the
Location lease in [hosts.md](hosts.md)); parallel participants would need a
worktree each and a merge, which is deferred. Whether to delegate a sub-task
or discuss is the Manager's own judgment, as for delegate-vs-research above;
the server never pattern-matches text to choose, and what each turn reads
follows from the action that created it, never from a mode switch
([CONVERSATION.md](../architecture/CONVERSATION.md), "What each turn reads"). `"all"`
is a participant option of the open-discussion request, never a token in
message text; everyday messages keep explicit `@`. Reaching a cap is never
silent, and whatever ends a discussion, the Manager reports on it. Every
turn in a discussion, the closing one included, acts with exactly the
authority of the person who owns the container (B8A), so its writes meet the
same gates that person's own turn would (memory writes under B10).

**Containers and budgets.** Every Agent-triggered turn is charged to a
container: by default the person's message that started the turn. When the
last Run of a wave has completed its chat turn (`finalizeChatTurn` →
`RoomDiscussionService.afterTurnFinalized`), its replies are parsed for
`@Name` mentions of roster Agents with the same rule the composer uses.
The recovery scan also considers completed Room groups before a discussion exists,
and a failed advance rechecks the group under the session lock before closing it.
The mention parser (`parseAgentMentions` in `packages/protocol/src/roomDiscussions.ts`; see
"Addressing and routing a message") treats mentions opening a reply or a line as addresses; a mention inside a sentence (an explanation,
a quote, an example) and code spans never do. Addresses to another Agent open an
**emergent** discussion on that message (the group's trigger message; for a
wave started by a delegation or research result that is the continuation's
hidden instruction, not the person's message — kept so, because marking
the person's message instead would put a discussion boundary before the
Manager's own reply): round cap 2 (the
person's round plus one the Agents opened) and the originating container's
scaled hard Agent-turn ceiling, replacing the fixed five-turn limit. With two
delegatable Agents the hard delegation bound is 40, so this is 80 turns; the two-round limit and participant caps
are unchanged. Two replies of one wave addressing the same Agent give it one
turn whose content is both addressed parts. A person opens an **explicit**
discussion with `POST …/discussions` — topic, participants (explicit, or
`"all"`, refused above five), shape `open`/`debate`, round cap (default 3 open,
2 debate) and a spend cap on priced Runs (default
`ROOM_DISCUSSION_DEFAULT_SPEND_CAP_USD` (protocol), USD 2 — a constant, as
there is no Space setting for a pipeline's bounded spend to default to;
subscription Runs are bounded by rounds). One discussion per conversation is active or waiting at its cap
(partial unique index); opening a second returns 409 naming it.

Every Agent-origin continuation charges the container: a delegated child
charges it when spawned (`chargeDelegatedChild`), and an
`agent_delegation_result` continuation joins the source's wave and delegates
only from what the container has left (`agentOriginContinuation`), never past
a discussion's spend cap. Inside a discussion the count is the row's
`turns_used` (an emergent discussion's waves count too; an explicit one's are
bounded by rounds); otherwise it is one counter on the task group of the
person's message, `budget_json.container_turns_used`, which every branch of
the chain charges through its `budget_json.container_group_id` pointer. A
completion turn inherits the same shared budget, never a fresh allowance.
An explicitly declared task collaboration instead counts across those
containers. A newly declared Task after the previous one closes starts a new
accounting epoch without resetting old audit history; its continuation cause
remains the original human Run, avoiding an ever-growing lineage chain. A
container rooted in a person's own turn has no turn ceiling, declared
collaboration or not ("Person-authorized work has no total" above); a
completion turn of a collaboration may have at most as many children
outstanding as there are declared participants. The task and bounds are
checked again at admission, including after policy preflight.
A research acquisition an Agent starts (`research.start_acquisition`) carries
its turn's group (`origin_group_id`, through the pipeline job and the
Operation's progress), so its result and status turns are charged to that
container too; one a person starts opens its own. The
container model itself is described with the other execution budgets in
[EXECUTION_MODEL.md](../architecture/EXECUTION_MODEL.md) ("Containers and
Agent-triggered budgets").

**Waves.** The next wave is an ordinary domain-event continuation
(`agent_mention`, keyed `<discussion>:<wave>`) with one recipient segment per
addressed Agent, dispatched as the container's owner — so a wave has the
serialization, identity block, prompt and authority of that person addressing
the Agent directly (B8A) and no more. The first admitted recipient is the task
group's technical root and later recipients may point to it with
`parent_run_id` solely to serialize the shared workspace. That ordering never
changes the Room's permanent Manager: every group records the roster Manager
in `manager_agent_id`, and only explicit `delegated_run_ids` identify actual
delegation. An Agent the owner could not trigger — an
owner-only specialist on someone else's machine, or a private Agent the
dispatcher's own visibility check would refuse them — gets a `not_admitted`
notice (`metadata_json.discussion_notice`) and no Run; when that leaves nobody
to set working, no closing turn is spent either. A wave spans every task
group stamped with it — its dispatch plus any delegation result joining it —
and advances once, from the dispatching group, over all their replies.
Participants read the shared window (messages since their own last turn). In
a **debate** the first round answers the person independently, without
`@`-addressing peers — the serialized "replies already given" block is withheld.
Every later round goes to all participants with every answer of the previous
round, and asks each to compare the positions for the person without `@`-addressing
peers; routing never depends on their mentions.

**Ending.** A wave in which nobody addresses anyone converges; a wave that
would pass the round cap, a spend at or above the cap, or a spent fan-out
budget stops at `cap_reached` with a `cap_reached` notice naming the Agents it
held back (`held_mentions_json`); a person may stop it (`…/stop`, any member;
the running turn finishes). Whatever the reason, the Room's permanent Manager
— not the first participant or the task group's technical root — then gets one
closing turn (`agent_discussion_closing`) addressed to the person — agreements,
disagreements, next steps, who did not respond and why — outside the round cap
and inside the spend cap; its reply is `conclusion_message_id` (only the
closing turn keyed to the discussion's current round count concludes it). A
discussion at its cap stays open to `…/extend { rounds }`, which records who
added them, turns an emergent discussion explicit ("open a discussion"), and
dispatches the held Agents as the next wave. Adding rounds is a new decision
to spend, so the discussion then runs for the person who made it: their
authority re-checks the held Agents, their subscription executes the waves,
and they get a spend bound (another budget of the same size when the cap was
reached). A wave that loses the conversation's turn to a concurrent message is
retried by the `room_discussion_advance_retry` job, and so is one that met a
transient database failure (deadlock, serialization conflict, timeout, lost
connection). Advancing is idempotent per group: once a wave is complete, every
group in it is stamped `agent_run_groups.advanced_at` in the advance's own
transaction, and an advance that finds its group stamped does nothing — so a
retry, a queue release and a second finalization reaching the same wave never
announce, merge or dispatch twice. A late group of an advanced wave (a
delegation result) is advanced once itself, and names only the Agents its own
replies addressed. A wave that cannot be
dispatched for any other reason — the Host offline, the container's owner no
longer in the Room — closes the discussion with a `failed` notice rather than
leaving it running with nothing behind it. Discussion notices are posted by
the conversation, attributed to no one, so they are written even when the
person the discussion ran for has left. A delegation result that arrives
after its discussion stopped or reached a cap still reports into it, but
delegates nothing and opens nothing new; Agents a late or superseded reply
addresses are named in a `not_admitted` notice, never silently dropped.

**A person's message during a turn** is queued, not refused: a person must be
able to steer a running discussion. A message that cannot go into the active
Run its route reaches ("Ordinary send into an active turn" above) enters at
the next turn boundary — the running turn finishes first — and every later
turn sees it. The queue also covers a message outside a discussion. Do not answer that
with a plain `409`. The queue is its own table rather than a hidden message
in the tree, so nothing that reads the message tree has to filter it out.
`POST …/messages` with `queue: true` (the client's default for a message
without attachments) returns 202 with the queued message when another turn
holds the conversation, or when earlier messages are still waiting (a queued
message never overtakes them); it waits in `room_queued_messages`
(`rooms/messageQueueStore.ts`), outside the message tree, so no prompt, replay or
summary sees it until it is posted. A send, a release and a discussion's
advance all take the conversation's `room-discussion:` advisory lock first; a
send with attachments, or without `queue`, does not queue and so can go ahead
of waiting messages when the turn is free.
When a turn completes and the conversation's turn is free, the oldest waiting
message is posted with its **saved destination choice**, as its original sender
(`RoomDiscussionService.releaseQueued`). While a discussion is active the
composer offers "Current discussion" (the exact `discussion_id`) and
"Ordinary message" (no ID). The former is stamped into that discussion as a
new first round (`round_base`; its round cap counts from it, its spend cap does
not); the latter remains outside it. An explicitly joined message waits if a
wave is not yet advanced, including a quota-held wave, rather than turning into
an ordinary message. If its chosen discussion closes before release, posting
fails visibly; it never joins a different discussion. At a wave boundary a
posted message precedes the wave the Agents' replies asked for, and those
Agents wait behind it. Agents are held only behind a message that
was actually posted; a withdrawn or failed one lets the advance continue as
usual, and a turn taken by something else retries the advance. From a Project
writer (who may open and extend discussions) the new rounds are that person's
decision (B8A): they become the discussion's owner, within the spend cap
already set. Anyone else's message is one more round within the bound the
discussion already has. In a debate nothing is held: the next critique round
answers the replies to the person's message. A message with
attachments is never queued (its parts are claimed at send). A waiting message
that cannot be posted is marked failed and the next one is tried (a turn still
taken, an addressed Agent's host thread still on the turn that just ended —
409 `room_agent_turn_in_progress` — or a transient database error leaves it
waiting instead); it stays
listed to its sender only, with the refusal's reason (an internal error reads
"The message could not be posted."), until they dismiss it. Every
queued message also enqueues a `room_queued_message_release` job
(`rooms/queuedMessageReleaseJob.ts`), deferred while the turn is taken, so a
message is released even when no turn boundary did it — the turn ended just
before it was queued, or the server stopped in between (a release between a
wave's last Run ending and its advance still honours the saved destination;
a joined send waits for advance); a transient database
error defers the job rather than spending an attempt, and a discussion whose
advance failed and closed posts what waited for it at once. Its sender takes it
back, or dismisses a failed one, with `DELETE …/queued-messages/:id`.
`GET …/messages` returns what is waiting, and the viewer's own failed
messages, beside the page as `queued`. Without `queue`, a taken turn is the 409 it always was
(`conversation_turn_in_progress`; like every coded Room refusal, its body
carries `detail` for the reader beside `code`).

For a successful or degraded chat Run, releasing its Host dispatch claim is
not yet the conversation's turn boundary. New sends and queue release wait
for `chat_completed`, written after the reply and continuity have been
published, so the next message's context cannot precede that reply. A partial
chat finalization remains occupied until its retry completes; the worker's
existing terminal-chat reconciliation supplies that retry after a restart.
That retry is bounded (`MAX_CHAT_FINALIZATION_ATTEMPTS` in
`runs/chatTurnFinalizer.ts`): a failed materialization or reply publication records a
`chat_finalization_failed` warning on the Run, shown in its turn, and the pass
that reaches the bound writes a failed `chat_completed` with the last error, so
a finalization that can never succeed releases the conversation instead of
holding it for good.
This matches `turnReadModel.turnState`: failed, cancelled and orphaned Runs
release the turn without requiring an event that a failed worker may never
have written. Non-chat Runs do not acquire this completion requirement.
Already serialized recipients of the same group may still advance from their
predecessors' terminal results through the group's lifecycle projector,
including internal summary turns with no visible reply. Quota-held and
jobless parked Runs retain their existing turn-release exceptions.
The wave recovery pass waits for every group in the wave to complete, advances
past busy candidates between passes, and retries earlier candidates after reaching
the end. A failure in one conversation does not delay the others.

**Cost lines, by funding source.** The two ways a Run is paid for are bounded
differently because only one of them can be attributed: a priced Run has a
money figure of its own, so a discussion's spend cap bounds priced Runs only;
a subscription's window utilization is account-wide — shared with everything
else the login runs — so it is shown, never charged to a discussion, and
subscription Runs are bounded by rounds, by the window itself, and by the
quota gate below. `GET …/discussions/:id` returns `usage: {
priced_usd, subscription: [{ account_label, tokens, window }] }`: money on
priced Runs (catalog-costed `token_usage_events`; the spend cap bounds only
these), and one line per CLI login the discussion's Runs spent — a Run spends
its host thread's copy (`host_id`, `runtime_key`, `runtime_installation`) when
it is not bound to a ModelProvider — with this discussion's tokens there and
the account's fuller window (`kind`, `utilization`, `resets_at`) from the
latest cached reading (`host_runtime_usage`; no probe on a read). The
percentage is account-wide and never charged to the discussion
(`rooms/subscriptionLogins.ts`). The client reads the detail when the
discussion's record changes — once per wave, not per poll — and the group
header renders one line per funding source, marked past the Space's warning
line.

**Subscription quota gate** (`rooms/quotaGate.ts`). The gate coordinates a
shared subscription by trigger origin (ADR 0017): turns Agents set going
spend the account unattended and, by default, wait only when its window is
full (100%). A Space owner/admin may explicitly choose a lower reserve line
to keep part of the window for manual use, while a person's own message is
their decision in that moment and is never held — it proceeds until the CLI itself refuses. A
held turn deliberately does not keep the conversation's turn (below), so a
person is never queued behind Agents waiting for a window. The Space
policy `subscription_quota` (`warn_pct` 70, `reserve_pct` 100; a
`ScopedSettingsStore` descriptor in `providers/subscriptionQuotaPolicy.ts`,
edited on the Providers page) draws two lines. Claude Code, Codex CLI and
Antigravity ACP are eligible for the gate. Cursor's billing-cycle meter is
display-only and is excluded from admission probes, same-installation refusal
holds and waiting recovery; its interrupted work can only go on with another
ticked account or model. Every **Agent-triggered** admission — the first Run of a domain-event continuation (a discussion wave,
its closing turn, a delegation result, a research result:
`dispatchMessageInTransaction` with `agent_origin`), a delegated child
(`queueDelegatedChildrenInTransaction`), and a serialized recipient inside a
continuation group (`queueWaitingDependencyRunIfReady`) — replaces its job
enqueue with `admitAgentOriginRun`: it reads the login the Run spends (the
cached reading; probed through `usage_probe` first when older than 60 s,
waiting at most 5 s inside the admission's transaction), and at or past
`reserve_pct` the Run stays `queued` with no job and
`output_json.waiting_for_quota = { window, resets_at, utilization,
account_label, login, held_at, job }`. A held Run does not hold the
conversation's turn: `conversationTurnTaken`
(`sessions/conversationRuntimeSessionRepository.ts`) skips it and every Run
parked waiting on it, transitively (a serialized recipient behind it, a parent
waiting for it) — never a queued Run whose job is enqueued, which is about to
run — and, since a group runs one Run at a time, every Run of the held Run's
group that is parked on a dependency or queued with no job (a recipient
serialized after one whose delegated child is held, say); a held or parked Run
that has its job again is about to run and holds the turn. So a person's
message goes ahead at once while Agents wait. Those Runs also let go of their
Agents' host threads (`dispatch_lock_id`, claimed when each was created), so a
person may address any of those Agents meanwhile; a lock is claimed back in
the name of the Run it was taken for. Whenever a
Run's job is enqueued its waiting markers are cleared. Admission takes both back: a held Run is admitted only when no
other Run holds the conversation — its own group's running Runs and queued
ones with a job included, since a group runs one Run at a time — and its host
thread is free; otherwise it stays held. Any other admission in a group that
gave the turn up (its held Run was cancelled, say) checks the same
(`enqueueWhenTurnFree`): it parks the Run (`output_json.waiting_for_turn`,
carrying its job), which does not hold the turn either and is admitted when
that turn completes (`admitTurnParkedRuns`, and on the minute pass). A person's message sent
directly, or released from the queue, while the discussion's latest wave waits
stays outside it when sent as an ordinary message (no new round or owner
change). An Agent reply to that ordinary message may still address another
Agent, but does not enroll them in the active discussion: a visible notice
outside the discussion explains why that follow-up was not admitted. Unmarked non-discussion turns and Agent-origin continuations (late delegation
or research result) can still add addressed Agents to the discussion's held
Agents; in a debate they are named as not admitted instead. Those held Agents
are checked against the discussion owner's authority when it next advances
and run in its next wave if one remains, or are named in its cap notice when
it ends there, as an emergent discussion held at its first Agent
wave does. A refusal read through an unreadable probe keeps its effect:
only a readable reading can say the window is no longer full. A notice is posted once per window —
a `quota_hold` discussion notice, or, outside a discussion, a
`subscription_quota_hold` system notice — and the discussion stays `active`;
its detail's `quota_hold` drives the header's "waiting for the window (resets
HH:MM) · continue anyway". What admits a held Run: "continue anyway"
(`POST …/conversations/:id/quota/continue`, Project writer), which admits every
held Run of the conversation on a login that person may spend
(`mayContinueLogin`: its host's owner, or for the built-in host — which has no
owner — a Space owner or admin; whose subscription it is decides whether its
reserve is spent, so a Run on another member's login stays held) — now, or,
while a person's turn holds the conversation, once it is over
(`continued_by_user_id` on the marker) — and records
`quota_override_by_user_id`/`_at` on the discussions that had such a Run held,
so their later turns on that person's logins are not held again (the record
spares no other member's login); each hold says whether the viewer may
continue it (`can_continue`); the
`subscription_quota_hold_release` scheduler task each minute, over every held
Run a page at a time, which admits once the login is below the line or the
window's reset time has passed, and otherwise refreshes the marker (and says
so again) when the window holding it or its reset time changed; and a delegated
child's FIFO re-evaluating its head, which admits it the same way. Stopping a
discussion does not cancel a held wave, which runs after admission and then
closes it; the Agents it held are named in its "already ended" notice. A
discussion stopped after an ordinary message took its last wave boundary has no
wave left to end it, so the stop itself dispatches the closing turn and names the
Agents held behind that message.
Stopping a discussion held at its cap ends it for good: the rounds on offer
are given up and a closing turn still waiting for the window is cancelled, so
no conclusion arrives hours later; a person who wants one asks for it.
Adding rounds to a discussion stopped at its cap, or opening a new one over
it, cancels a closing turn still held from that cap — the whole closing group
that has not started — (and frees
its Agents' host
thread), which would otherwise run first once the window resets. A delegation
result that meets a taken turn, a busy Agent or a transient database error is
retried by its job, never dropped. A person's own message is never held; past
`warn_pct` the composer shows the account's line (`GET …/quota`). That read is
a cache read (`conversationQuota`, never a probe) and each login carries its
`checked_at` and an opaque `login_key` (`cachedLoginReading`: a hash of the
copy and its current Usage pool identity — host-scoped, naming no account,
new when the copy signs in to another account). The 15-minute host sweep
and the additional Claude reset check refresh the cache (`modules/hosts.md`, "Subscription quota"). The client's
presentation rules are in `architecture/CONVERSATION.md`. Nothing
known about a login (no reading, an unreadable probe, a runtime without a
subscription, a Run bound to a ModelProvider) admits. A ModelProvider-bound Run
never spends a subscription: the binding excludes subscription providers
(`runs/remoteProviderBinding.ts`) and the provider proxy's lease needs an API
key, so such Runs are priced and bounded by the spend cap.

**Quota exhaustion is a cap**, never a silent end. A CLI Run whose error text
matches its runtime's `usage.quota_exhausted_patterns` (`RuntimeAdapterSpec`)
fails with `subscription_quota_exhausted` (`runs/retryPolicy.ts`,
`classifyRuntimeFailure`, applied in `remoteHostCliAdapter.ts`). The Supervisor
may park a bounded successor at the quota gate, with an explicit continuation
choice; it never retries that refusal immediately. See
[Runs and outputs](../architecture/RUNS_AND_OUTPUTS.md#attempts-cancellation-and-supervision)
for defaults, cancellation and recovery checks. Only the error the turn ended on (or, with none, the last lines of
stderr) is matched, never a notice logged earlier in the Run. Recovery holds
use per-Run controls rather than the conversation's reserve override. A later refusal
on an admission-eligible login with account-wide refusal evidence overrules an older reading (`refusedWindow` in
`rooms/subscriptionLogins.ts`): the gate reads that login's window as full
until the reset time the refusal itself named (`namedQuotaResetAt` in
`runtimeAdapters/quotaReset.ts`, which stays readable once that time has
passed and so says when the refused window has recovered), else until a
measured window that is itself exhausted resets, else for one 5-hour window
from the refusal — and not at all once every account window measured (or
reset) after the refusal reads below full. A window that is **not** exhausted never sets the wait: the week at
60 % says nothing about when the refused short window recovers and must not
hold a Run for days. That evidence is read from the **attempt** that was
refused (`run_attempts.error_json.runtime_failure`), not from the Run row: the
Supervisor requeues a refused Run, and its own error then says only that a
retry was scheduled. The Supervisor first copies the CLI's words onto an attempt
that lacks them. The vendor's wording is read against the refusal's own
clock, so "resets 3pm" names that afternoon and is not pushed a day out on
every later pass. Failed physical attempts remain refusal evidence after their Run
has been parked for recovery. When a wave contains an unrecovered terminal Run whose window has not reset since,
the discussion ends `cap_reached` with `stop_reason = 'quota_exhausted'`,
its "continue anyway" is cleared, the refused recipients are held beside the
Agents the wave's other replies addressed (so adding rounds sets them working
again), and the cap notice carries that window's `resets_at`; the Manager's closing turn then passes the gate like any
Agent-triggered turn, so it runs at once on another login and waits for the
window (or "continue anyway") on the exhausted one.

Explicit terminal model-capacity refusals from registered ACP runtimes can
also stop a discussion when the Run has no admission-eligible subscription
login. The discussion records `quota_exhausted` with an unknown reset and
keeps the refused recipients for a later round. Cursor follows this rule.
Its conversation quota row continues to show the cached billing-cycle
measurement and its measurement time, while the Manager's closing turn
follows its own login's gate.

Residual: two Agents that keep politely addressing each other converge only at
the round cap; there is no earlier detector (deferred register). Residual:
`agent.wait_for_results` has no timeout of its own, and a delegated child Run
has no time budget unless one was explicitly set; a wait ends when the child
finishes, is stopped, times out at such a limit, or passes through orphan
handling. Residual (quota): a gate probe is bounded to 5 s inside the
admission's transaction and the minute re-check to 30 s per login; a host that
is slow to answer is decided on the cached reading.

## API Surface

- `POST /api/v1/rooms` — create a Room (writer authority on the Project).
  `personal: true` opens, or reuses, the caller's personal Room in that Project
- `POST /api/v1/rooms/:roomId/conversations` — explicitly open a Conversation
  draft and its execution preflight; this is the only way to create a Room
  Conversation. By default (`room.conversation.create`, also through the
  generic action entry) the caller's newest unused set-up draft of the Room
  is returned rather than duplicated; `reuse_open_draft: false` always creates
  a new one, which the browser's setup of a new conversation (Room page and
  Project chat panel) sends, so choices made for it never land in an older
  empty conversation. Admission is the same either way. The browser's
  [draft setup](#draft-setup) sends that command through the generic action
  entry (`POST /api/v1/actions/room.conversation.create`) under one
  `Idempotency-Key` per draft and request, then reads the conversation with a
  keyless `GET .../conversations/:sessionId/messages?limit=1`. The browser
  stops replaying a POST without a receipt seven days less an hour after the
  key's first request; the server's terminal operation records become due for
  scheduled cleanup seven days after they finished. A held receipt's keyless
  GET may continue past that deadline and is still checked for visibility. An
  `auth:required` 401 clears the stored key and receipt with the tab's
  sessionStorage and leaves the draft
- `POST /api/v1/rooms/:roomId/conversations/:sessionId/archive` — archive an
  idle Conversation
- `POST /api/v1/rooms/:roomId/conversations/:sessionId/restore` — restore an
  archived Conversation on the same execution setup
- `DELETE /api/v1/rooms/:roomId/conversations/:sessionId` — move an idle
  Conversation to the recycle bin
- `GET /api/v1/rooms/:roomId/conversations?status=deleted` — the recycle bin
  (Project writers only)
- `POST /api/v1/rooms/:roomId/conversations/:sessionId/restore-deleted` —
  restore from the recycle bin to the list it was deleted from, within 30 days
- `POST /api/v1/rooms/:roomId/conversations/:sessionId/retry` — manually retry
  the original message using its persisted input and pinned context when all
  current recipient Runs failed. The request returns 409 if a recipient has
  completed or the batch is otherwise ineligible.
- `POST /api/v1/rooms/:roomId/conversations/:sessionId/references` — copy
  picked content into a thread that already exists
- `POST /api/v1/rooms/:roomId/conversations/:sessionId/proposal-continuations`
  — continue the conversation after a Proposal it produced was decided; the
  body names the Proposal id.
  The web client follows the `run_ids` in the command receipt and refreshes
  visible replies through the normal Room transcript read.
- `GET /api/v1/projects/:projectId/conversations` — the Project's list of
  conversations across the viewer's Rooms, with `empty_rooms`; enrols the
  viewer in the mainline unless `enrol=false` (a pure read that changes no
  roster); `list_version` versions the whole list for page joining
- `GET /api/v1/projects/:projectId/mainline-room` — the Project's mainline
  Room, enrolling the viewer on first open
- `GET /api/v1/projects/:projectId/rooms` — the Rooms index: the Rooms the
  viewer is an active member of (mainline first, then by creation) with
  audience, `person_count`, `agent_count`, `conversation_count` and
  `last_activity_at`, plus `viewer_can_write`; enrols the viewer in the
  mainline. Rooms the viewer is not in are neither returned nor counted
- `GET /api/v1/projects/:projectId/readers` — who may be invited into a Room
  here. The gate is the answer: a caller absent from the result gets the 404 a
  missing Project gives
- `GET /api/v1/rooms` — list Rooms, optional `project_id` filter
- `GET /api/v1/rooms/:roomId` — Room detail with rosters
- `GET /api/v1/rooms/:roomId/agent-candidates` — visible existing Agents and
  separately typed preset factories; `q` filters by name over the whole
  eligible set, and `in_project` marks (and orders first) Agents already on
  the Project's Agent list
- `POST /api/v1/rooms/:roomId/agents` — add/reactivate a specialist with
  explicit private Room-share confirmation and optional `restore_workspace`;
  the Agent is added either way, and joins the Project's Agent list in the
  same transaction. The restore commits with the roster as a
  `room_agent_workspace_restore` Job of the exact closed thread
  (`workspaceRestoreJob.ts`); the Host call is the Job's, after re-checking
  membership, Project write, Host ownership and that no newer thread exists. The
  Job carries one Host operation identity and a generation ordered after the
  thread's archive intent; every attempt repeats that operation. A still-pending
  archive of the thread is settled first under its own identity. Host answers
  are classified (`hosts/managedWorkspaceOperations.ts`): done; definite
  refusal (`live_conflict`, a stale or mismatched operation, a Host without
  `managed_workspace_operations`), told once in the conversation; or temporary
  and unknown (offline, timeout, unsent frame, interrupted move, any other
  error), deferred and repeated without consuming attempts until it settles or
  the request is withdrawn. After a week the person is told once
  (`managed_workspace_restore_overdue`) and the same operation keeps being
  reconciled hourly; the deadline never settles an unknown outcome. The Job's
  operation identity, generation and `include_workspace` are fixed when it is
  enqueued — except a cwd scope that follows an archive whose own scope was only
  inferred (`include_workspace_after_archive`), which is fixed once, before the
  restore is first sent, from what the Host confirmed that archive did. A Job
  an earlier release queued (scope inferred, no marker) keeps its operation's
  parameters, since the Host may already hold them; once its receipt settled,
  one corrective operation (`follow_up`, its own identity and a later
  generation, saved in the payload before it is sent) restores the cwd after a
  profile-only restore when the archive took the cwd, or the profile alone
  after a cwd restore refused on a live cwd the archive did not take. When the
  profile came back but that corrective cwd restore is refused — another
  Agent rebuilt the shared cwd (`live_conflict`), which is never overwritten —
  the Job ends `partially_restored` (its result keeps the refusal) and the
  conversation is told once that the Agent's own state came back while its
  earlier cwd stays archived on the Host (notice detail `restored: partial`);
  it is never reported as restored. Before any of this, an identity-less
  archive ever sent in the Conversation must be drained by the Host (see
  `hosts.md`). The receipt says only `restore_requested`
- `POST /api/v1/rooms/:roomId/agent-presets` — instantiate and add a preset
- `DELETE /api/v1/rooms/:roomId/agents/:agentId` — remove a specialist and
  revoke future Room grants; closed threads commit `pending_archive_at` with an
  `archive_generation` and the Host archive runs after commit as operation
  `archive:<thread>:<generation>` (repeated when the Host reconnects, and by the
  jobs recovery pass while it stays connected; the shared cwd is included only
  for the last Agent out, decided when the intent commits and never recomputed;
  a re-added Agent's next Run settles it first — see `hosts.md`, "Archiving
  what an Agent leaves behind")
- `POST /api/v1/rooms/:roomId/agents/:agentId/reset-context` — reset a
  host-bound specialist's vendor session (Host owner and Project writer)
- `POST /api/v1/rooms/:roomId/agents/:agentId/summarize-context` — ask a
  host-bound specialist to write a summary of the conversation so far into its
  current vendor session (Host owner and Project writer; 409 while the Agent
  is handling a turn or has no session yet). A handoff-shaped turn
  (`modules/hosts.md`, "Conversation summary and restart") whose
  document is an `agent_handoff` Artifact on the Project; the session continues
- `POST /api/v1/rooms/:roomId/agents/:agentId/restart-from-summary` — retire
  that session and start the Agent's next turn from the summary it wrote in it
  (409 when the current session has none)
- `GET/POST /api/v1/rooms/:roomId/invitations` — list or create human
  invitations; pending invitations carry owner approvals; `invitation_id`
  reads one exact invitation under the same access. The list answers the
  Room-not-found 404 to a Project reader who is neither an active member nor
  party to any of the Room's invitations (ADR 0018 decision 3); an invitee or
  approval owner reads their own before joining
- `POST /api/v1/rooms/:roomId/invitations/:invitationId/decision` — approve or
  reject one owned private-Agent share
- `GET /api/v1/rooms/pending-approvals` — owner-scoped pending private-Agent
  approvals across readable Rooms
- `DELETE /api/v1/rooms/:roomId/members/:userId` — remove a non-owner member
- `POST /api/v1/rooms/:roomId/owner-transfer` — transfer to an active Project
  writer Room member
- `POST /api/v1/rooms/:roomId/owner-claim` — recover a suspended Room for a
  Project owner or Space owner/admin; a caller without that authority gets the
  Room-not-found 404 unless they can already see the Room, in which case 403
- `GET /api/v1/rooms/:roomId/conversations` — list conversations
- `GET /api/v1/rooms/:roomId/conversations/:sessionId/messages` — paged history
  (`message_id` reads one exact message, as a command receipt's read-back does).
  With `known_revision` (empty for none held) the answer carries the page's
  `revision`, a digest of everything the viewer would be given. While it is the one
  the client holds, the answer is `unchanged: true` without the messages. The page is
  read and access is judged all the same; only the transfer is saved.
  The first history page includes `active_run_ids` for the conversation's
  unfinished Room Agent Runs that the viewer can read, including Runs whose
  dispatch or delegation is recorded on an older message.
  Every history page includes `delegated_runs`: of the Runs its messages name, those
  an Agent delegated and the viewer can read, each with its parent, Agents, status and
  times (`DelegatedRunLink`). It saves no Run read; it says where the reply belongs.
- `POST /api/v1/rooms/:roomId/conversations/:sessionId/messages` — send a
  message; supports direct `@agent` recipient segmentation or manager
  coordination with optional `coordination_target_agent_ids` (active Agent
  members of the Room), optional explicit per-recipient backend selection, and
  server-owned `input_parts` for images or authorized text-file snapshots.
  Host, CLI, Primary and attachment scope are pinned before this call.
- `DELETE /api/v1/rooms/:roomId/conversations/:sessionId/queued-messages/:id` —
  take back one's own message still waiting for the turn, or dismiss one that
  could not be posted
- `POST /api/v1/rooms/:roomId/conversations/:sessionId/discussions` — open an
  explicit discussion (Project writer); `GET` lists the conversation's
  discussions, `GET …/discussions/:id` returns one with its waves, cost lines
  (`usage`) and `quota_hold`, `POST …/discussions/:id/stop` (any member) and
  `…/extend { rounds }` (Project writer)
- `GET /api/v1/rooms/:roomId/conversations/:sessionId/quota` — the Space's
  subscription lines, the windows of the logins the conversation's Agents run
  on (cached), the Agent-triggered Runs held at the reserve line, and the
  viewer's own API plan sources (`plan_sources`, display-only; see
  `provider-policy.md`, "Conversation plan sources");
  `POST …/quota/continue` (Project writer) admits them now ("continue anyway")
- `GET /api/v1/projects/:projectId/host-execution-targets` — the caller's
  online remote Hosts, this Project's Locations, and reported CLI
  adapter/installation choices for the host-bound Agent selector

## Invariants

- Room membership never widens Project authority.
- A Room message carrying an image or file reference validates every selected
  recipient's prompt capability before claiming the turn, inserting the
  message, or creating any recipient Run. One incompatible or unknown image
  target rejects the complete send; it never fans out a partial Room turn.
- Conversation input images are pending, Space-scoped media rows until the
  sender's message claims them in the same transaction. Current-file
  references are re-authorized through Project Folder reads and frozen as
  bounded message-owned resources, so later workspace changes do not rewrite
  transcript or retry input. A `file_reference` freezes its text in
  `conversation_file_snapshots`. An `input_resource` freezes a
  content-addressed blob. Do not re-read the workspace for either.
- A reference is resolved once, under the attacher's identity, with oversight
  excluded, and never re-read. Nothing re-authorizes it per turn, because
  there is nothing live to re-authorize.
- A copy into a wider audience is refused until confirmed, and the refusal
  names who would gain access. Audiences are measured by asking the read
  gates, never by a second description of them.
- Content from outside Rainver is fenced at attach time and labelled
  `external_untrusted`, and that label survives being copied again.
- Room-only grants never widen global Agent visibility; every grant check also
  requires an active membership in the same Room.
- There is exactly one active Manager and it is always the system-managed
  Assistant; roster mutation cannot replace or remove it.
- Invitation activation is atomic with member insertion and grant creation;
  any roster revision, owner, or Agent-status mismatch invalidates approvals.
- An invitation without history freezes every existing conversation to its
  current audience in that same transaction; a frozen conversation is never
  widened, and every conversation-scoped read ANDs its audience term.
- There is at most one active Room owner. Removing an owner requires transfer;
  claim is permitted only while the previous owner can no longer write the
  bound Project.
- Room navigation stays inside the Project Shell. A Room is reached from the
  Project's **Rooms** entry, a conversation row, a limited group's ⚙ in the
  cross-Room conversation list, the Project Agents page's "Add to Room", or
  the chat panel's "Open in Room" link. There is no global `/rooms` route and
  no cross-Project Rooms index; every Room belongs to exactly one Project.
- A [Room add](#mutable-roster-and-room-only-privacy) completes the
  [Project link](../architecture/PROJECTS.md#project-agents). Removing either
  membership leaves the other intact. No list names a Room the viewer is not
  an active member of.
- A Room does not turn `agent_run_groups` into a conversation container; each
  message is its own collaboration task.
- The vendor CLI runtime session, when resumed, is permitted runtime state and
  never a source of truth — Rainver retains full replay capability (ADR 0004).

## What a person reads of a conversation

Every reader of `messages` that answers a person uses
`visibleRoomTranscriptSql` — the page, the pick-by-id surface, the recent
context window — and it is applied unconditionally rather than behind a flag:
`room_display = 'internal'` is written only by `addRoomInternalInstruction`, so
it is vacuous for an ordinary session. Do not put the filter behind a flag.
That flag would be a second copy of the same rule. Agent replay and continuation lookups still read
the internal rows through `visibleMessagePathSql`, so those rows stay in order.

A domain-event continuation is the system talking to the Room's own Agents. It
is stored as a `user_instruction` so replay sees it in order, and carries
`room_display = internal` on its agent-group row as well, so the group timeline
does not show machine prose under the manager's name. The group such a
continuation opens is named after the event, not after the instruction text.

The group timeline is gated per message by the Run that produced it: a group is
reached through its root Run, and a child Run inside it can be private or belong
to a Room the viewer left.


### Held closing-turn terminal owner

Discussion open/stop/extend discover the session's closing Runs before any
session/discussion lock. Open, extend and quota continuation take the conversation
queue, Project audience, Room and conversation admission locks in that order.
Lifecycle projection takes the same locks before locking the group. Nonlocking
Room/Project writer/member preflight retains the locked authoritative checks.
Held-group cancellation goes through the same canonical Run terminal writer,
preserving other output fields while removing quota/turn markers. Discussion
state, Run, Proposal/request publication and Host thread lock release commit or
roll back together. New Run membership conflicts without late key acquisition.
No Host IO or new approval authority is introduced.

Open/extend discovery checks writer authority without locking the Room. The
work phase locks the Room after the queue and Project audience, then reads
visibility and writer authority again. PG tests hold both the
Room row and a linked request key, proving key refusal occurs without waiting
for that Room row; revoked membership/foreign scope remains hidden and unchanged.

A held closing Run may still own an execution lock (dependency parking precedes
orchestration's finally release). Canonical terminal refusal is not treated as
success: the same transaction records `markRunCancelling` with the requesting
person, retains the execution lock and relies on the existing cancellation-intent
recovery to enqueue the Agent job and stop/settle through the existing protocol.
It does not release another execution owner's lock or claim cancellation already
completed. The no-lock path still publishes terminal/request state atomically.
Query-only Room/Agent dispatch/managed-assistant helper signatures accept Queryable;
no prepared port is cast to a PoolClient and no lifecycle methods are granted.


### Isolated delegated execution

New delegations must specify `workspace_access: "read"` or `"write"`.
Missing, null or invalid access is a correctable error. Only `read` requests
read-only execution, and a read-only parent can delegate only `read`. Older
Run contracts without an access value retain write behavior.

After the parent yields or finishes, the
[group projector](../../server/src/modules/agentGroups/lifecycleProjector.ts)
evaluates siblings under that parent. Active children include running,
cancelling and waiting Runs (review or dependency), plus `queued` Runs with
a current `agent_run` Job in `pending`, `claimed` or `running` state. The
remaining queued children await admission. The projector checks whether
**every active and queued child** has `execution_workspace_version: 1` in
its contract and both `workspace_location_id` and `delegation_id` on the Run.

- **All siblings qualify.** If any parent workspace binding lacks a saved
  checkpoint or its commit, admission waits. Otherwise the projector attempts
  to admit every unadmitted queued child in turn, including all writers.
- **Any sibling fails the check.** Legacy, shared-directory and mixed sets
  follow reader/writer FIFO. An active writer blocks admission. Otherwise the
  projector attempts to admit consecutive readers at the head of the queue.
  A writer at the head can only be admitted alone, with no active children.
  Later readers cannot pass it.

Admission attempts do not guarantee simultaneous execution. Budget and
subscription quota checks still apply. A quota hold can leave a child queued
without a Job. Actual concurrency depends on Host capacity, placement and
[workspace leases](hosts.md#location-lease-task-worktrees-and-git_after).

Ordinary multi-recipient messages and discussions remain serial. The ordinary
Conversation × Agent thread is exclusive. Delegations inherit the parent's
workspace version without upgrading legacy contracts. Independent version-1
Location-backed delegations use separate scoped Host threads outside the
ordinary continuity index, even for the same Agent.

In an isolated Location-backed Room, an explicit read-only code review
can request a follow-up, in the same or a later coordinator turn, via
`review.previous_run_id`. The server validates the previous verified review,
audience, runtime, workspace and context before requesting session reuse. Each
review Run has its own current Git basis. A first review (`review: {}`) or
an ineligible continuation starts fresh. Placement can share the coordinator's
worktree under a Host read-only lease. Human turns remain ordered.
For serial writes to the same open batch, `continuation.previous_run_id`
requests the same writer's session, also in a later coordinator turn. The server
checks the saved checkpoint, audience, Agent version, runtime and recorded
context. The Host still places the new Run and takes the exclusive lease.
An oversized context falls back to a fresh session with the previous saved
commit and bounded result when authorized, as does any other verified source
whose session cannot be resumed. See
[delegations across turns](agents.md#delegations-across-turns).

Both paths check the previous Run and earlier dispatched Runs on the thread.
For a restricted Room child, only the exact current framing summary for the
same instructor and owner qualifies, delegated by this coordinator Run or an
eligible earlier turn of it. The expected summary comes
from the same merge function that records a delivery in `runs/contextTaint.ts`.
Compare the entire stored summary for every dispatched Run, including the
original turn after a second or later resume. Each Run must still have the
same full-access grantees. The summary may also carry the instructor's own
`core:browser_page` read: every new Run of the conversation inherits it, so a
fresh session would be held to it too. Private source content, other plugin
reads, personal memory grants and incomplete provenance on a marked Run exclude it. These
checks leave the stored visibility and source protections intact. The
[Runtime Context request](runtime-context.md) retains the full
prompt for fresh placement.

Isolated forks start from the parent's saved checkpoint and target the
parent's workspace branch. The durable checkpoint Job re-evaluates admission
on success. A waiting parent is not resumed while a child's completed changes
still owe integration. Partial or failed child work
is retained and is not implicitly published.

Quota admission and account summary lines use shared account meters only.
Independently scoped model/family allowances remain separately visible in Usage
and do not make other models unavailable. A scoped CLI refusal is retained on
its interrupted Run rather than treated as account-wide evidence. Native quota
recovery can explicitly authorize one alternative model from the same installed
CLI, using the same scheduler, conversation/authority checks and attempt cap.
Choices that only name the current ACP model by an alias are skipped. A retained
native session needs a matching resume id and known context occupancy of at
most 4,096 tokens or a quarter of its window, whichever is lower. The scheduler
rechecks this before admitting an authorized model switch;
see [runtime adapters](runtime-adapters.md).

### Retained-Project grant lifecycle

Invitation activation rechecks the locked Agent/owner snapshot and the same live
issuer predicate used by execution before writing any grants. Approval owners'
user rows are share-locked before Room/invitation locks; owner account disable
updates that user first, then revokes retained cross-Project grants and invalidates
pending cross-Project invitations in the same transaction. Project removal or
loss of writer authority invalidates pending invitations involving that issuer
under the existing Project → Room fence, as well as revoking issued grants.
Room removal changes the roster revision, so the old approval cannot activate.
Restoring authority never reactivates these grants/invitations; fresh consent is
required. Ordinary private-Agent sharing retains its existing viewer-owner policy.
Roster `private_shared_user_ids` and candidate `shared_with_user_ids` filter the
current owner, unrevoked grant and live execution eligibility consistently.
There is currently no production Space-member revocation writer; direct database
membership changes receive the live denial only, not a claimed durable lifecycle.

A recovery pass advances finalized discussion waves whose original completion
handler did not reach the advance step. The same wave advance lock and
`advanced_at` receipt prevent duplicate rounds.

### Personal Assistant excerpts

A signed-in person may send a reviewed text message to an existing,
initialized Room conversation. The server checks the source owner and
visible branch, refuses private participant Sessions, and rechecks selected
Assistant replies with the clean-output and personal history gates.
`agents/privateTransfer.ts` checks the active target Space, Project, Room,
conversation audience, chair and selected participant. A short-lived digest
binds the exact text and destination to the preview, including membership
row versions, participation revision and bound Host. Membership loss and
re-entry invalidate the prior approval even when the names match.
Login timestamps and unrelated account edits do not change authorization.
Preview and send take the conversation queue lock before the Project,
Room, turn lock and Session row. Both refuse a waiting queue or occupied
turn. Receipt replay rechecks standing without competing with its own Run.
The single-use update and `RoomService.sendMessageInTransaction` share one
transaction. A busy or refused send cannot leave a copied message behind.
The Room receives text with the `private_assistant_excerpt` shared-source
marker, so the personal model's ordinary Room transcript reader excludes it.
Only the request supplies the assigned task, title input and resource link
detection, including on retry. The title sweep and model refinement use
the same server marker and parser and skip malformed transfers. Ordinary
messages retain their text even when it resembles a transfer.
The reviewed JSON stays on the transcript.
A resumed Host thread omits marked transfers from the conversation
increment embedded in its recipient instruction. The visible message path
alone cannot establish that the resuming Agent was the reviewed recipient.
No personal Session pointer, attachments, model permissions or Host choices
travel with it. Later messages require fresh selection and consent.

### Queue dependencies

`messageQueueStore.ts` owns queue insertion, listing and sender withdrawal.
`messageQueue.ts` releases the oldest entry through `RoomService` in the
caller's transaction and rechecks an external sender before posting. Room and
external conversation entry points both use the shared queue insert.
