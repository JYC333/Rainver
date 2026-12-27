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

Grouping has one rule, `attentionGroup` in `packages/protocol/src/agentAttention.ts`,
over the facts the row itself shows ([Conversation status](#conversation-status)).
The server projects it and the client applies it again to what it has learned since:

1. the viewer owes an open reason: `needs_you`;
2. the work's activity is executing or the hidden `active`: `working`;
3. any other unfinished activity, or a reason somebody else owes: `waiting`;
4. unread that is actually prompted: `recently_finished`;
5. otherwise `idle`.

A conversation's own work uses that conversation's activity, whoever's Run or Task
causes it; a Task or lone Run uses its own Runs. An unread reply that is not
prompted because its conversation is still active therefore leaves a finished
Task in `idle` until the activity ends; the reading state itself is untouched. Display order is
needs_you, recently_finished, working, waiting, idle. Inside each group the server
sorts by business activity descending, then work_key ascending for stable ties.
A child requiring the viewer promotes its top-level work and identifies the child.
Delegated Runs' own `awaiting_answer` questions are excluded by
`sessions/messagePath.ts` (`delegation_id IS NULL`): they create no personal reason
and do not promote the parent for that question.

## Conversation status

This section is the only rule for what a list says about a conversation, and for
when unread is shown, counted or lights a navigation dot. A new
list, badge, count, dot or picker uses it; none derives its own answer from Runs, Tasks,
`is_running`, a group, an unread window or a work's raw `unread`. Changing a meaning or its order means
changing it here and in `packages/protocol/src/conversationActivity.ts` (the group:
`packages/protocol/src/agentAttention.ts`).

**Facts.** A conversation has three independent facts for one viewer
(`ConversationStatusSchema`):

| Fact | Meaning |
|---|---|
| `activity` | What its unfinished Agent work is doing, or `null` once every Agent has ended, handed its result on and replied |
| `needs_you` | An open decision or question in it is this viewer's to answer (`reasonNeedsUser`) |
| `unread` | The viewer's real reading state in it, reported even while it is active |

It also carries the optional `workspace_integration_status` label.

**Activity, strongest first.** When several are true, the first is the
conversation's activity (`runActivity`, `strongestActivity`):

| Activity | From |
|---|---|
| `executing` | A `running` Run, or an ended turn whose reply is still being delivered |
| `cancelling` | A stop was accepted; the Run has not ended |
| `merging` | No Agent runs; a workspace batch is being merged |
| `waiting` | `waiting_for_dependency`, a workspace, quota or turn wait on a running or queued Run, or a delegated result that has still to resume its parent |
| `queued` | Admitted, not started |
| `awaiting_person` | `waiting_for_review`: unfinished, whoever has to decide |
| `active` | Only Agents the viewer may not read are unfinished |

Every unfinished Agent counts, including delegated children and other Agents of
the conversation's groups, so a child's return and its parent's continuation
leave no gap in which the row looks finished. Provider-only jobs are not Agents.
Two kinds of Run never count, by the same rule that leaves them out of the current
list (`currentRunRules` in `semantics.ts`):

- **Replaced by a retry** (`supersededAgentRuns`): of the same work, through a
  whole chain. It then holds nothing, whether it is unfinished, its reply was
  never delivered or its delegation never returned. A retry in another work, a
  cycle or a missing predecessor replaces nothing.
- **Routine background** (defined under [Reading automation](#reading-automation-and-result-presentation)),
  including its background children, so it cannot spin over a real unread reply.
  It counts while it holds a reason the viewer owes, or when a Task the viewer
  reads owns it. A product's own upkeep, such as tidying Project documents, is not
  owned by the Task whose Run only set it off. Workspace merges are not routine. An
  ancestor the viewer cannot read makes nothing routine. History keeps all of them.

**Display.** `presentStatus` (`apps/web/src/modules/conversation/ConversationStatus.tsx`)
is the one presentation rule:

1. Any activity shows one activity mark. Its accessible name says which.
2. Unread shows by the [unread prompt rule](#when-unread-is-prompted): no activity, and only if it is real.
3. Needs action is a separate badge and shows beside either.
4. While active, settled merge labels (merged, no changes, unmerged) are hidden;
   a merge in progress or one needing attention keeps its label.

### When unread is prompted

One rule decides every unread mark, unread number and navigation dot:
`promptsUnread` in `packages/protocol/src/conversationActivity.ts`. Unread is
prompted once all activity has ended and it is still unread. While Agents run,
wait, queue, merge or hand results back it is not shown, not counted and lights
nothing. When the last one ends it appears everywhere together, and reading it
removes it everywhere. `unread` itself stays the real reading state throughout.

<a id="opening-it-clears-it"></a>
**In a conversation, only what opening it reads is unread.** A Run counts there while the
transcript shows it (`in_transcript` in `repository.ts`, `readIn` in `readModel.ts`): its
reply, the visible notice of its merge, or, without either, the turn itself under the
person's message that asked for it. Nothing else that goes on beside a conversation's turns
leaves a mark, a number, a dot or a notice there once it has ended: a summary for the
Agent's next session, the repair of a merge, tidying Project documents, a Run an API client
started, a result the viewer reads only as a summary, a decision somebody else owes. Such a
Run stays in the work's history.

The rule asks what the transcript shows, never which kind of Run it is, so new background
work cannot bring back a mark that nothing clears. What a person has to know of it, a
failure above all, is said where they look instead: by a message or a notice in the
conversation (a [summary](hosts.md#conversation-summary-and-restart-agentgroupssessionhandoffts) they asked for), a
status label (a merge), or its own page (Project documents). A new kind needs such a place.

A whole work can speak in several conversations, so counts and work rows ask
`workUnreadPrompt` (`packages/protocol/src/agentAttention.ts`), the same rule per
unread subject:

| Unread subject | Waits for |
|---|---|
| A reply or result a conversation shows | That conversation's activity, whichever work it belongs to |
| Anything else of a Task, lone Run or group: a result no conversation shows, a decision somebody else owes | The work's own activity |
| Anything else of a conversation | Never counted: opening it could not clear it |
| A decision this viewer owes | Never unread: it is Needs action |

Outside a conversation, the work's detail reads what it shows
([result presentation](#reading-automation-and-result-presentation)).

A work counts once if anything in it prompts. A Task still running elsewhere can
therefore count for an unread reply in a conversation that has ended: that
conversation shows its dot and the Task row shows its activity with **Unread
item**. `active_session_ids` on a work names its conversations that still have
activity, including activity the viewer cannot read, without saying more.

Needs action is independent. It keeps its own count and still lights the
navigation dot while its conversation is active.

<a id="the-personal-count"></a>
**The personal count.** `unread_count` is the server's count of such works over the
complete personal window, every Space and page included. It and the red dot are
not derived from the rows on screen, nor from the difference between two pages: a work
that is new on the first page may have been counted on a later one all along. Only an
answer that says the total sets it: a frame, `/snapshot`, a page of the personal list, or
a first page that is all there is. After that `AttentionStore` moves it (`unreadIn`) by
nothing but what this tab learns of works known to be in that total: what they prompt now
minus what they did there.

- Of a work in the first page of the [answer it holds](#one-personal-answer) that is
  everything learned since: a later reading of its conversations, an accepted send, a
  confirmed reading. Groups ask the same function (`shownUnread` in
  `agent_work/conversationFacts.ts`) with the same facts, so the numbers, the dot and the
  headings change at one moment.
- Of a work past it, only a confirmed reading, and only if its row was read in the very
  state the total is of (the same `version`).
- Where neither says enough, the number stands and the server counts: one `/snapshot` for
  everything that waits (`calibrate`), and no timer. This is so for a confirmed reading of
  any other work while there are further pages, for a first page that does not say its
  total, and for an answer that may be from before a reading confirmed to this tab
  (`mayPrecede`).

<a id="a-status-ahead-of-the-works"></a>
**A status ahead of the works.** A reading of a conversation can say that it is
unread, or waits for the viewer, before the counted page or a mounted window holds the
work that says so. It speaks for every work in that conversation, not only for the
conversation's own: the reply or question may belong to a Task, which may be counted already
through another conversation, sit on a later page or not be the viewer's. So nothing is
guessed. The conversation's row shows the mark at once, and what goes on there is its own
work's as well and moves it at once. A new reply or question moves no work to another
heading, and no number, until a page of works says whose it is (`shownGroup`, `shownUnread`):

- A question is the own work's once any window lists that work with it, a list of outlines
  too. An outline names no unread version, so a reply waits for a page that does.
- What a page said of a work is over with a later status that has no such mark. If one after
  that has it again, it is news like any other (`overSince`).

When a reading says one of the two and this tab did not know it, whether it knew otherwise or
had never read that conversation, `AttentionStore.catchUp` reads `/snapshot` once for the
personal numbers and rereads the mounted windows that lack it without the 5 s pause. The row
may therefore lead its heading and the numbers by one request; if it fails, by the time to the
next frame or window reread.

Most first readings are no news, so nothing is read where that could bring nothing:

- A window at least as new as the status has had its say: read later (`as_of`), or in the
  state of the same `version`. This spares a first page, a first frame and every row that
  mounts while nothing changes.
- Where another window holds a work that says the same, that work decides: it has to belong
  to the window that lacks it, by its owner, Project and group, and before the last row
  loaded there. A window with a work that says it lacks nothing.
- A window being read is looked at when it arrives, and read once more only if it is older.

All conversations of one answer share these reads, and each news is looked at once, so
nothing repeats by itself.

**Compatibility.** Released clients may validate what they receive strictly, so a new field
goes only to a client that asks for it. Frames carry
`active_session_ids` only for `x-rainver-unread-prompt: 1` (`unread_prompt=1` on
`/snapshot`); lists have always carried them for every client.
`x-rainver-attention-conversations: 1` (`conversations=1`) asks for a page's
`conversations`, in frames and in lists, for the `version` and `unread_count` of a page of
the personal list, and for a status read's `version` and
`unread_states`. A list of outlines has its `conversations` without that: only they name the
unread versions an outline leaves out. The count follows the rule for every client. With a
server released before `active_session_ids`, the client falls back to the work's activity,
then to its Runs, but cannot correct that server's count for works outside the page.

**Not this rule.** Notices (toast, sound, system alert) announce a new exact revision
once and keep [their own filters](#global-aggregation-and-delivery). Retention and `isWorkRead` use the real reading
state. Grouping does follow this rule. Unread papers in Reading and private assistant threads are other meanings.

**Conversation and work.** A status belongs to the conversation the work speaks
in, not to the Task that owns the Run. A For me or dashboard row is one whole
work (`useWorkStatus`, `agent_work/workStatus.ts`):

- A conversation's own work (`identity.kind` is `session`) **is** that
  conversation: activity, unread and Needs action are the three facts every other
  list shows at that moment. There is no exception by entry. The page the row came
  from is itself [one reading](#one-reading-per-conversation) of them: it neither
  overrides a later one nor is overridden by an earlier one.
- An unread reply of such a work in another conversation is named by its source
  instead of as this conversation's unread: it shows **Unread item**. A pending
  decision is never unread here: the person's own is Needs action, and one somebody
  else owes is a reason in the row.
- What a page prints about its Runs must agree with the row. The line naming Agents
  names those running, or those waited for when none runs, and is left out when
  the page's activity is not the one shown; so is a resource wait. A reason the
  viewer owes is left out once the conversation no longer needs them.
- A Task or lone Run row aggregates its members: the strongest activity
  (`AgentWorkItem.activity`), its prompted unread and its own Needs action.

`group` orders the list and its counts and is not a second status label on the
row. Only [whose a new reply or question is](#a-status-ahead-of-the-works) waits for a
page. For anything else it never does: `shownGroup`/`shownPage`
(`agent_work/conversationFacts.ts`, read through `useShownPage`) regroup every loaded
work from the shown status, this tab's accepted commands and the readings the
server confirmed, and correct the page's complete counts by exactly those moves. A
work the current list no longer retains (`isRetainedWork`), or that left the chosen
group filter, leaves at the same moment.

- The page's group stands until something learned since changes the rule's answer.
  A work about which nothing new is known never moves or leaves.
- The held page stays as the server sent it, so a newer page replaces the
  correction, and a late older one is corrected again. A work that two windows hold
  is shown in both as the later page has it (`broughtUpToDate`). Works that no page
  holds are never guessed.
- The personal list has the counts of the [answer held](#one-personal-answer). A row past
  that answer's page may have been read in another state: another `version`, or an earlier
  `as_of` where the server names none. What is learned of its work may be in the counts
  already, so it moves the row alone, and they stand until the server has counted again.
- A filtered list of several pages has the counts of the page read last. What the
  conversations of a work read before them have said by then is in them already, so that
  work moves them only by what was confirmed to this tab later.
- Only a confirmed reading marks anything read. Opening or previewing a row changes
  nothing by itself: its badge, its group and the counts move together once the
  server has confirmed what was displayed.
- A status names no reason. It ends a page's `needs_you` only where everything that
  page lists as owed is in that very conversation; any other decision stays until a
  page says it is made. A status that asks for the viewer moves no work there.
- Loading a child page confirms nothing and moves nothing by itself.

**What it does not change.** Scheduling, access, notices and
reading are owned where they were. `RoomConversation.is_running` remains only as
the hint that archive and delete will be refused.

**Unreadable Runs.** An unfinished Run the viewer cannot read contributes `active`
and nothing else: no id, Agent, count, reason, phase or that it waits for a person
(`unreadableActiveSessions`, behind the same Session gate; its status never leaves
that query). `active` is the weakest activity, so it never replaces a phase the
viewer may read, and it is one value, so a hidden phase change changes neither the
status nor the stream's `version`. Only the first such Run starting and the last
one ending are visible, and only when nothing readable is unfinished. Replaced
and routine ones do not count either: the server applies `currentRunRules` to
their origin and lineage, whoever may read those, and passes on only the
conversation. A Task counts there only if the viewer reads it.

**One source.** `agentAttention/conversationStatus.ts` derives every status from
the facts and works of the snapshot projection. The stream's `version` covers all
of them, so `active` appearing or ending is announced
too. `GET /api/v1/me/agent-attention/conversation-status` reads the same
projection for up to 50 named conversations. Conversations that are idle, unknown
or not readable are all simply absent.

<a id="one-reading-per-conversation"></a>
**One reading per conversation.** Every server answer that speaks of conversations is
one reading of them at one server moment (`as_of`): a status read, a stream frame,
`/snapshot`, and each page of any list. A page brings in `conversations` the status of
every conversation its works name (`namedConversations`); one it leaves out has nothing
to show. `conversationStatusStore.ts` keeps the latest reading of each conversation for
one account, and every row, group, number, dot and directory count is derived from it.
An answer is taken in whole before anything is derived from it
(`AttentionStore.together`), so no list shows half of one.

- **Which one stands.** The reading with the later `as_of`, whichever arrives last. Of
  two of the same instant, the one that arrived while the other was being read; the
  stream speaks last. What a new connection says, or is asked for after it opened, is
  not held back by an earlier answer. A frame without a page has no time of its own: it
  says at most that what is held has not changed.
- **What lies on top.** Only what the server has confirmed to this tab since. An
  accepted send is `executing` where the reading has no activity. A confirmed reading, or
  a manual unread, settles exactly the version it names (`readingReceipts.ts`: subject,
  revision, attempt, and the later `state_version`), and never another reply, revision or
  conversation. The last 1,000 are kept, and any older one while the reading held of its
  conversation was made before it and would say the opposite without it. A confirmed
  command asks for a read, and the first answer asked for after
  it (`nextOrder`, this tab's own order) replaces what was shown ahead of it, whatever it
  says.
- **Whether anything else is unread.** A status names its unread versions
  (`unread_states`, at most 20), so a conversation stops being unread when each of them is
  confirmed, and not before. An empty list means that they cannot all be named: the
  conversation is then read again instead of guessed about.
- **A confirmed decision** asks for that read too, but withdraws nothing by itself. A
  list page can be older, unfinished or silent about a reason (a Task's proposal
  names no Run), so it cannot prove that nothing else is owed: Needs action stays in
  every list until the server's answer. Only the answered reason's own line goes.
- **Leaving the screen is not news.** When the last row of a conversation unmounts, its
  reading stays, so no number, dot or other list moves. At most 4,000 are kept; the
  least recently used go first, and never one on screen or one the numbers are counted
  from. A conversation that returns is read again only if a change was announced
  meanwhile, or if no live stream would have announced one.
- **A refusal is news.** From then on every conversation is known to show nothing, so no
  older page speaks for it (nor prints its reasons or unread items), until an answer of
  its own. Nothing asked for before the refusal brings anything back. The first
  successful read after it, even of one new row, reads every row still refused again in
  the same batches; another refusal ends that round, and nothing repeats it but the next
  change. [Leaving a Space](#leaving-a-space) is the same for that Space alone. Another
  account starts with nothing.
- **When a status is read.** For the conversations on screen that no page has just
  brought: when a frame brings another `version`, on a snapshot or resync, on return to
  the tab, for a row that mounts without a current reading, and after a confirmed
  command, which also asks for one the numbers are counted from. On screen is also every
  conversation that a work of a shown list names (`useShownPage`, `namedConversations`): a
  Task's reply is in one that may be no row there. The list follows it on whichever page
  the work was loaded, until the work or the list has gone. There is no timer. All
  rows share one read per change, in batches of 50, one request at a time, and a change
  announced during a read causes exactly one more. An accepted answer is announced even
  when it says the same. A failed read keeps what is shown and retries with backoff (5 s
  to 60 s).
- Directory, Project and Room lists refresh their rows on their own schedule; a
  status never waits for that.

<a id="leaving-a-space"></a>
**Leaving a Space.** The server authorizes every answer anew, and the membership list
tells the tab which Spaces the person is in. What was read or asked for before they left
one never speaks of it again, also once they are back (`spaceAccess.ts`):

- Everything of that Space goes at once, on screen or not: its works in every window and in
  the personal answer, its conversations' readings, receipts and accepted commands. Several
  Spaces left together are one change, and what belongs to other Spaces stays.
- A personal answer with further pages may count works of that Space nobody has seen. Until
  the server has counted again, its headings and numbers are those of the works listed.
- An answer already on its way, whichever kind, is taken without that Space. If it loses
  works by that, its version and total stand for something else than what is shown, and
  neither is used. A personal first page with further pages that may be from before is not
  taken at all, whether a frame or the list's own read brought it: the `/snapshot` read
  asked for on leaving tells.
- Nothing asks after the Space while the person is out of it: no status read, and no window
  filtered to it, which shows as refused.
- On leaving and on coming back everything shown is read again once (`recalibrate`), by the
  single request each part has. If the stream itself was refused, coming back opens it again
  once instead, and its first answer reads everything.
- After coming back, only what the server read since says anything of the Space: an answer
  asked for after they left, or one read later than such an answer by the server's clock.

A window refused for one Space (403/404) lets go of that Space alike, and what is on screen
asks once more for itself; the membership list decides whether anybody goes on asking.

**A server released before these fields** sends pages without `conversations`. What its
works say of their conversations is then read from them (`pageConversations.ts`): what
the works of that window said before and no longer say is over, anything else known
stays, and the conversations on screen are read for themselves. A status without
`unread_states` keeps the versions this tab knew, unless it newly prompts, and a
confirmed reading is followed by a read. One without a `version` cannot be told from news
where no window has a work that says the same: the first such batch of rows has the numbers
and the lists read once more. A list page does not say its total: where it brings another
first page before the stream does, and for a reading past the first page, the
[count](#the-personal-count) waits for one `/snapshot`. Such a page does not say that a mark
[is over](#a-status-ahead-of-the-works) for a work it does not list; only a status does.

**Freshness.** The server judges a viewer's window every two seconds, so a committed
change normally shows after at most that pause plus one projection, in the tab that holds
the stream; the other visible tabs then read their own window. A frame with a page brings
the statuses with it; other conversations on screen follow with one status read. A stream
silent for 25 s (60 s before its first frame) is closed and replaced even if its socket
looks open: the fallback snapshot corrects the lists at once and the stream reconnects
with backoff. A hidden tab reads nothing by itself, not even what failed before: the
statuses, the count, the lists and the directory each keep that they are due. On return to
the tab they are read once, and a stream that was refused, or silent for more than 15 s, is
opened again. A page that reads one work itself follows the version by the same rule
(`useAttentionChange`).

**Exception.** Private assistant threads are outside every shared projection. Their
own directory says only that one is busy, shown through the same component.

**Regression.** All paths are under `apps/web/src/modules/agent_work/` unless given. The
first three suites answer from one fake server with a clock and state of its own
(`attentionServer.test-support.ts`). What must not flash is checked in every state on the
way, not only in the last one (`pictures.test-support.ts`).

- `attentionTransitions.test.tsx`: rows, groups, headings, numbers, dot and directory
  through leaving and returning (with and without a draft), late and slow answers in
  either order, receipts and manual unread, several works and conversations, filters and
  later pages, a refusal and another account. It runs against the present server and
  one whose pages have no `conversations`.
- `attentionStore.test.tsx`, against the same two servers: [leaving a Space](#leaving-a-space)
  and coming back with late answers, frames, receipts, sends and unloaded pages; a first
  status ahead of the lists, and that old news reads nothing; a Task's conversation on a
  later page, under a filter and through changes without a page. Works that move
  between the first page and later ones, in both directions, in every order of the list, the
  stream, a status, a reading and `/snapshot`: every number and heading on the way, and how
  often the server is asked to count. News that a status of the viewer's own conversation
  tells before any page of works, on a refresh and on a return, with the count at once, late
  and failing: replies and questions of its own work, the viewer's Task and another person's,
  also while that work starts or ends, with every heading, row and number on the way.
- `attentionRecovery.test.tsx`: [reports](#reading-a-conversation) and a
  [refused stream](#global-aggregation-and-delivery).
- `conversationStatusEntries.test.tsx` renders all eight kinds of list at once and
  compares the rows, the personal count and the dot at every step. A new list joins it,
  and none is ever left out.
- `conversationStatusStore.test.ts`, `readingReceipts.test.ts`,
  `pageConversations.test.ts` and `attentionWindows.test.ts`: order, exact versions,
  retention, failure, refusal and disposal, and the same work in two windows.
- `AgentAttentionProvider.test.tsx`: a silent stream, the count between frames and the
  one order of the personal rows, headings and numbers.
- `packages/protocol/test/agentAttention.test.ts`: the prompt rule by subject, and
  what an answer says of conversations.
- `server/test/conversationStatusDb.test.ts`, on PostgreSQL: delegation, reading, Tasks,
  access, the unread versions a status names, outlines, the count across pages, and what a
  client gets that does not ask for the newer fields. It
  also shows the built app the server's own count and statuses for the same rows. Every kind
  of background work goes through the same steps there: it appears, ends, and leaves nothing
  that [opening the conversation](#opening-it-clears-it) would not clear
  (`support/conversationReading.ts` opens one as its page does). A new kind joins that table;
  its producer's own test does the same with what it really stores
  (`projectWorkDocsAgentDb`, `conversationAccountsDb`, `hostThreadsDb`).
- `server/test/agentAttentionSnapshotDb.test.ts`, on PostgreSQL: every page of the personal
  list names the stream's state and total, and no other list does.
- `apps/web/src/__tests__/unread-prompt.browser.mjs` takes the built app from running to
  needs action, ended and read in For me, Recent and a Project, in both themes and
  widths. It also checks every painted picture while lists come and go, and Recent with
  a slow, a failing and a refusing Space.

**Reuse / Dependency Check** (one reading per conversation, view reports, Recent)

- Existing repository capability found? The snapshot projection and its revision vector,
  the account stream and `AttentionStore`, `commandOutcomeUnknown` and the operation key
  of a view report, the verified list prefix (`readPrefix`) and `PartialSpacesNotice`.
- Existing installed dependency found? No. TanStack Query is not installed, and a cache by
  request would not order answers about one conversation that come from different requests.
- Mature external option evaluated? n/a: which reading of a conversation stands is domain logic.
- Chosen approach: extend.
- Why: pages, frames and statuses already come from one projection at one server time, so
  naming the conversations in each lets the existing store order them. This replaces the
  rule that a status always overrides a page and the badge hidden on open. No table,
  poll, stream or request per row was added. Leaving a Space reuses the Shell's membership
  list, `recalibrate` and the order of answers.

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
and another batch supplies the displayed warning. How a row shows it beside
activity and unread is [Conversation status](#conversation-status). Existing human-attention
reasons retain their grouping priority. A settled status remains visible in Idle
within the existing list window and in History until a newer visible user turn.
Delegation-to-parent
landings do not count as a target merge.

The Agent Work stream announces these changes to every list. Both row entries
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

Work DTOs expose `unread_session_ids` from the canonical read projection before
child pagination, so a Task containing replies in several Sessions only marks the
unread Sessions. Displayed replies use `useAttentionViewing`; opening a list is
not a view report.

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
Tidying a Project's documents
(`policy_context_json.managed_execution=project_work_docs`) qualifies whatever its
origin, after a turn or by a person's **Organise now**: its result is the documents,
and [their page](project-work-docs.md) says what went wrong.
An explicit manual automation fire uses the recorded fire provenance and stays
visible. Workspace integrations and Task-owned work retain their own handling.
Routine Runs with a current reason assigned to the viewer still appear under
Needs you. Routine Runs in a mixed conversation do not move its row or supply
its current-list badges or its [activity](#conversation-status), and their replies never
advance its reading cursor, so confirming one cannot read or hide an earlier reply
the person has not seen. History and authorized item reads retain all
executions, including routine outcomes and failures; there their results are read
by default, because no list ever announced them. A manual unread on one holds in
History and the item only; it does not bring a routine Run into the current list.
Content updates use the existing clearable Inbox pointers, owned by Reading.

A non-conversation detail presents the work's current result directly
(`WorkOutcome`): a pending decision first, else what is still going, else the
latest result. Listing a Task's status, a merge or a proposal as a reason reads it, so what
somebody else has to decide does not stay unread; a proposal in Needs action is left as it
is. It acknowledges exactly what the Turn on the page shows, once that
Turn was read for the work as the page now has it: a Turn kept on screen while the
next read runs, or a read that failed, acknowledges nothing.
`GET /runs/:id/turn` names it as `reading_subject`, always one exact version:

- the reply message, for a viewer who reads it in its conversation: a Session they
  can read that is no private channel, on the branch it now shows, neither internal
  nor replaced by a retry. The work's own subjects follow the same rules;
- otherwise the Run's own result. Such a viewer keeps the text the Run already
  gave them and learns nothing about the message. A Task or lone Run has this subject
  too; a conversation the viewer reads does not, because
  [nothing there shows it](#opening-it-clears-it);
- `null` while the Turn has not ended, or when a reply its viewer can read is not
  shown in it (the server's own notice, an empty text): nothing is acknowledged.

Turn streams omit the field, because released clients validate them strictly. A
server released before it names no reply, so an ended result is still
acknowledged there and a reply is not.

`data-unread-elsewhere` links to every conversation of the work that still holds an
unread reply, the shown reply's own conversation included: an older message, one
marked unread by hand, another version, a notice, or a reply whose acknowledgement
was refused. Nothing there is acknowledged by opening the work. A conversation is
left out only while all its unread replies are ones this open is acknowledging
(`isConfirming`), or its current result is still loading; a result whose part of the
page could not be downloaded counts as one that could not be read. When only Runs of a
later child page speak in one, **Show more conversations** loads that page.

Once an ended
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
only the baseline and revision checks. The complete order of the Runs is computed
once per read (`repository.ts`), never joined to each row, whose cost would grow with the
square of the history.

`viewerProjections.ts` keeps that projection and its facts for 5 minutes after the last
reader has gone, so a reload, a dropped connection or a phone picked up again is refreshed
from live facts instead of built anew. Projections that nobody reads hold at most 12,000
Runs together per pool; the ones left last stay. Keeping one authorizes nothing: every use
compares it with the viewer's memberships and all source revisions in a new database
snapshot, whoever built it and however long ago.

One restored from the durable summary below is kept as long. It has no facts, so it answers
only the revision it was stored in, without reading the summary again; anything else, a
change or history, reads the current summary or builds anew. It takes part of the same
bound by the size it was restored from, one Run for each 3 KB, which is about what it holds
in memory. Every projection takes at least one Run, so viewers without any are bounded in
number too. One that was never built is not kept.

A reader that finds the same revision under construction ends its own
transaction and returns its connection before it waits. It then opens a new
repeatable-read transaction and checks membership, revisions, clock, deadlines
and live workspace waits again before using the result, so a revocation made
during the wait applies to it. A failed build is retried by a waiting reader.
After three waits a reader builds for itself. A reader given a caller's open
transaction cannot end it: it waits inside that transaction and keeps the
caller's snapshot.

`workSummary.ts` stores one compressed, replaceable row per viewer in
`agent_attention_work_summaries` after the source transaction releases its
connection. It contains the bounded first child page of each currently
eligible work across `all_visible`, the complete notice keys and classification,
conversation statuses, the version, unread count and live wait observations. The first build stores
it at once. While its projection stays live, later refreshes store it at most
every 30 seconds, and an unchanged poll stores the latest projection once that
interval has passed. An older row never matches a new revision. A viewer who reconnects
after a change therefore pays one full build, unless the projection is still kept in memory.
No message bodies, Run outputs, full history or credentials enter this row. Reopening after disconnect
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
the cost of a complete projection. The live Run query checks Room access
against the Run already being read. Pending proposals and their joined Run
share that inherited Room check while retaining both content access checks.

With live facts, a personal reading change reloads only the viewer's decisions
and reprojects only the works whose stored decisions differ.
`progress.ts` can refresh a Run's status, attempt or chat completion through the
same authorized reader when every changed writer slot connects directly to
its previous transaction and names a single Run. The projection reuses
unchanged work objects and their hashes. A named Run outside the viewer's facts,
such as another person's private Run, is read again through the same authorized
reader. While it stays hidden, only what it can change for the viewer is
refreshed: which readable conversations have hidden activity, and the merge
labels. If it is visible, a full rebuild loads
its lineage. A merge label is the one other fact that reads a Run's status, the
Run that checks or continues the merge, so it is read again for the changed
Run's conversation, or for every labelled conversation when that Run is hidden.
**A new fact that reads the status of another Run must be refreshed in
`progress.ts` too**, or a kept projection says something a complete build does
not. Mixed changes, multiple Runs on one
slot in a transaction, skipped revisions (including several commits on one
connection between two polls), changed membership, ACLs, expiry or
missing facts require a full rebuild. With live facts a full rebuild still runs
every access, retention and count query, but each Run row carries a version of its
contents (`md5` of the row) and only rows that differ from the live ones are sent
and parsed; a Run the query no longer returns is gone. The complete id order
travels once, on the first row, and must be attached after the rows are
numbered: attached before the sort, a cold read of 5005 Runs copied it into
every sorted row and wrote 2 GB of temporary files. Dependencies a Run declares
are authorized again each time. A work is projected again only if an input of its
projection changed (`inputsOf` in `readModel.ts` lists them all). **A new input to
`projectWork` must be added to `inputsOf`**, or the list keeps the old item;
`agentAttentionSemantics.test.ts` compares random changes with a build from
nothing. A changed workspace wait can reproject
the affected work from live facts. Every refresh rechecks aggregate eligibility
and notices across all works.

**Reuse / Dependency Check** — This uses the existing PostgreSQL writer slots,
canonical projector and retention query, with Node's asynchronous zlib for
bounded storage. A separate cache service would still need the same database
snapshot to validate membership and access. No new dependency or background
worker is required.

The tabs of one browser keep one authenticated SSE connection between them; the Web Lock coordinates external alerts.
Active streams for one user, from several browsers or devices, share completed and in-flight projections after a repeatable-read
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
  complete `counts`, `next_cursor`, server `as_of` and, with
  `x-rainver-attention-conversations: 1`, `conversations`: the
  [status](#one-reading-per-conversation) of every conversation the page's works name,
  from the same projection. With that header every page of the viewer's own current works
  (nothing chosen but `cursor` and `limit`) also has `version` and `unread_count`: the state
  it was read in, as frames name it, and that state's [count](#the-personal-count) over all
  pages. Group filtering does not
  reduce counts. all_visible never broadens content or command authority.
  With `x-rainver-work-outline: 1`, a `view=current` list returns outlines
  (`outlineWork`), up to 2,000 in one page whatever `limit` says: the same works, reasons
  and counts, without read revisions, without the unread ones that `conversations` names,
  and without ended Runs. An ended Run stays for 10 minutes, while a reason names it, and
  where it is the only one that says where another conversation of the work is listed. If
  more than 100 would stay, those that place a conversation come first, then those a reason
  names. The directory counts from these; a server without them answers with ordinary pages.
- `GET /api/v1/me/agent-attention/conversation-status`: `conversation=<space id>:<session id>`,
  repeated 1–50 times. Returns `as_of` and `items` for the named readable
  conversations that have something to show; see [Conversation status](#conversation-status).
  With `x-rainver-attention-conversations: 1` it adds the `version` of the state it was read
  in, as frames name it, and an unread one names its unread versions in `unread_states`, or
  gives an empty list where they cannot all be named: more than 20.
  Refused, unknown and idle conversations are absent alike.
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
  without another click. A source that joins or leaves the locked ids while the command
  is admitted answers 409 `attention_scope_changed`: nothing was written, and the same
  views may be sent again as a new request. How the client makes up for a failure is
  under [Reading a conversation](#reading-a-conversation). Current clients opt into result
  versions and conversation attribution on the streams, preserving older frame layouts.
  The aggregate unread badge follows
  [When unread is prompted](#when-unread-is-prompted), separately from pending
  actions.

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
surface, routine background Runs excepted, and (b) the person's own latest `role='user'` message in that Session —
replying is reading everything before it there. That Session's older replies and
results are read (`readModel.ts`, derived per read from `messages` by
`(space_id, session_id)` through `ix_messages_space_session_created`; nothing is
written for them), so the newest reply of a long Room conversation is enough and
history seen or answered elsewhere does not stay unread. A subject at the same
instant, anything newer than the cursor, replies in another Session of the same
(Task) work, a Task's `run_result` that no transcript shows and the non-sequential
subjects (task, merge, proposal, authorization, decision) keep their own state. A manual unread holds until the next view of that
message or an own reply in its Session made after the decision
(`agent_attention_read_states.updated_at`). A manual
unread increments the version, so an older preview effect cannot consume it;
a later explicit open confirms the new version. A new attempt or message revision
also invalidates the older callback. Source revisions are compared for equality,
including attempt identity, never ordered by digest or across Run event indices.

`readStateService.ts` owns the transaction and per-user/subject advisory lock;
`admission.ts` discovers only the ids to lock (connected Runs, Projects, Proposals,
replies and merge notices, pending authorizations, readable Tasks and stopped merges),
locks them, and repeats that id discovery under the locks. A different answer is a 409
`attention_scope_changed`. Only then does it read `facts(..., { selectedRunIds, includeReads: false })`, once; a
subject outside the locked ids is the same 409, never an unlocked decision. A new kind of
reading subject must be added to `lockScope`. The admission reuses its locked facts within the same host-branded operation transaction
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
Agent's source Space. `ConversationScope` aborts work on destination, person and role changes and
`ConversationLink` keeps navigation in the source Space. Every surface uses
`ConversationRunControls` with `runs/useRunActions`; authorization reconciliation
never also resumes a Run, and every command rereads its canonical Run. A failed
reread after a successful command is a separate `refreshError` note, not a command
failure, so the person is not invited to repeat an applied command.
Room and direct-chat message rows carry `data-message-id` so Agent Work can
bring an exact message into view; the attribute is presentation only.

The reusable Room composer scopes file search and snapshots as well as image
input. The conversation controls retain their explicit stop command. Signal composition uses the compatible listener-based helper.

Shared Room/Run request controllers are also released after normal completion.
`WorkOptions` offers sharing and Save as workflow in the work's own Space,
whichever page it is open on; see [Runs and outputs](../architecture/RUNS_AND_OUTPUTS.md).

### Reading a conversation

Every conversation surface (ConversationSurface, direct ChatPanel) calls
`useAttentionViewing(spaceId, sessionId, { messages, ready })`: once its transcript
has rendered it hands the displayed message ids, each with a fingerprint of the
shown body and open-question flag (`shownVersion`, the inputs the server's message
revision covers, never the revision itself), to the Shell provider's `ViewReporter`
(`agent_work/viewReports.ts`). The hook keeps the bodies it displays now, to
fingerprint only a new or changed one and hand over only a changed display (typing
renders the surface without either); a body that leaves the display, the conversation
or the page is let go. Each mounted surface registers separately; a
Session reports the union of its surfaces, and one surface leaving or changing
its set never removes another's. Each Session debounces and runs one serialized
loop of `POST .../views` batches of at most 200 ids, sending only ids whose
displayed fingerprint that surface has not yet reported successfully while the tab
is visible. A reply updated in place (the placeholder written while a Room waits
for approval, then the final body under the same message id) is therefore reported
again; rerendering an unchanged body is not a new view and cannot consume a manual
unread, and a paused open's surfaces still wait for another open. A body that
changes while its report is in flight stays unreported. Direct chat's client-only
streaming placeholder ids are not reported. The reporter never learns
revisions or work identities. Reading reports survive delivery-coordinator
initialization and StrictMode effect
replay; opening a conversation never suppresses its new-revision alerts. A surface
outside the provider reports nothing.

What counts as a view is what the person could see:

- Coming back to the page (visible and focused again) is a new view of everything on it.
  A reconnected stream, a refresh or an online event is not.
- A surface that stays mounted out of sight reports nothing (`AttentionInSight`, such as
  a collapsed Project sidecar). Back in sight, it is a new view.
- A surface that has left, a manual unread (below) or another account ends a report that
  is still waiting. What was displayed there is never reported afterwards.

What a failed report covered stays unreported, and every later attempt is made from what
is on screen by then:

| Failure | What follows |
|---|---|
| The answer was lost: network, 5xx, `idempotency_in_progress` | The same batch again under the same key, so a committed read is not decided twice |
| 409 that only says something changed meanwhile: `attention_scope_changed`, `demotion_exposure_changed`, `release_room_changed`, or an older server's unnamed conflict | Nothing was written. What is on screen is reported as a new request, checked against what there is now |
| Any other refusal | Neither time nor an announced change repeats it |

The first two are tried again by themselves three times, after 1, 2 and 4 seconds, and
from then on once for each announced change. When the stream opens (or its fallback
snapshot answers), on an online event, on the page's Refresh and on a return to the
page, everything still unreported starts over, refused reports included. A Session
whose displayed content changes is reported in any case.

Agent Work consumes these entrypoints; the
authenticated Shell owns the aggregate provider described below. See
[Conversation](../architecture/CONVERSATION.md) for the existing sender/update
paths and explicit preflight behavior. The aggregate provider owns no conversation content or execution lifecycle.

### Commands in flight

Every send and Run command also reports an in-flight **row hint** to the Shell
provider's `LocalActivityStore` (`agent_work/localActivity.ts`, hooks in
`useLocalActivity.ts`): Room sends (`ConversationSurface` send, live-input resend,
opening a discussion), the direct ChatPanel send, a Room Proposal decision that
continues the conversation, and `useRunActions` (approve, reject and resume as a
decision; stop and abandon as a stop). Each hint names its exact source Space and
conversation or Run (and authorization request); quota recovery reports nothing.
Hints are presentation only, never written or sent, and outside the provider the
reporter does nothing.

## Web workbench

`apps/web/src/modules/agent_work/AgentWorkPage.tsx` is registered as a personal
built-in module at `/agent-work`, inside RequireAuth. The desktop Global Rail,
mobile bottom tab and Home button link there without a Space prefix. The rail
and mobile tab show a red dot when either personal needs-you or unread-work
count is nonzero, with both counts in the dot's accessible label; unread work counts
by [When unread is prompted](#when-unread-is-prompted). The Home button
shows both counts numerically, including zero. The source Space filter is shared by the directory and work list via
`?space=`, including when changed in the Shell. The other work filters
(scope, Project, group, current/history and history start date) are local state. The browser remembers the last conversation opened in Conversations (formerly Agent Work) for each account.
The personal assistant and its private participant Sessions stay outside the directory and attention projection. The personal assistant stores a marker and reads through the
[account API](agents.md#account-personal-assistant). A directory selection
stores only source identifiers. Restoration asks the source Space for that
exact Session using the Recent endpoint with `session_id`. This read checks
access again, including for an archived Project, without listing neighbours
or joining a Room. The viewer and all saved identifiers must match. A Project sidecar expansion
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
Project lines share one label per Space (`core/useSpaceLabel.ts`): a repeated name
adds the Space type, and within one type the end of the id, and a unique name stays
bare. Work rows, the conversation directory and the direct-chat picker use it too. Search matches name, that line and the id. A Space whose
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

**Recent** requests `GET /api/v1/sessions/directory/recent?limit=20&offset=0`
in parallel for the selected Spaces. Each Space returns an authorized page
of active direct Sessions and existing Room memberships in active Projects.
The query applies the frozen audience and orders by latest visible Room
message (creation for empty conversations) or direct Session update, then ID.
The browser verifies Space and reader and deduplicates by Space and Session.

Each Space is read, refreshed, retried and withdrawn by itself
(`recentConversations.ts`), so the slowest one, or one that fails, holds back no other:

- Rows appear as each Space answers, always as the newest across what has answered so
  far, by one order. While any Space has not answered, the heading's own line says
  Loading; nothing moves when it goes.
- **Load more** adds twenty and only ever appends: while a Space is still being read
  further, no row older than its last one is shown yet, because its next ones may come
  before it. A changed list version restarts that Space from offset zero.
- A refresh or a return reads each Space again and replaces its rows when it answers.
  Whatever asks for a refresh meanwhile gets one more read after it.
- A Space whose read failed, or whose list never held still, keeps the rows of its last
  read. `PartialSpacesNotice` names it with Retry, and it is tried again by itself after
  5 s, doubling to 60 s (`listRetryDelay`, as every list), and on an online event.
- A refusal removes that Space's rows at once and is said in a muted line. Only the next
  refresh or return asks again. An open detail that is refused starts Recent anew, once;
  further refusals leave the replacement read running, and an authorized read allows a
  later refusal to do it again.
- Another account, or a changed set of Spaces, starts with nothing: no row of a Space the
  person has left stays for even one render.

Recent uses the same work opening rules as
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
A For me row shows its status by [Conversation status](#conversation-status); work without a conversation (Task-only or standalone Run) keeps its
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

Each row's status is the shared [Conversation status](#conversation-status). Space,
Project and Direct chats levels show distinct needs-action and unread counts of
distinct works (`summarizeAttention`). The two are independent, as in the personal count: unread follows
[When unread is prompted](#when-unread-is-prompted) alone, so a work that owes an answer
and holds an unread reply counts in both. A decision counts only where this viewer owes
it, and by itself is not unread. A work counts once in each of these places:

- its Space;
- its own Project, or Direct chats when it is a direct conversation;
- the Project or Direct chats that lists a conversation it marks. A Task that replies in
  a Room and in a direct chat therefore counts in both places while both are unread, and
  once in the Space.

A Task or Run with neither a Project nor a conversation counts in its Space alone, never
in Direct chats. The scope is everything the viewer can see, so these numbers can exceed
the personal one, which counts only the viewer's own works.

These counts, and the
reasons and Runs that command feedback matches, come from one `all_visible` window
of the Shell `AttentionStore`, mounted only while the directory view is shown and read
to its end as outlines: one request for up to 2,000 works, or page after page from a
server without them. They are derived from the same readings as the rows
(`AttentionStore.everyWork`, `marks`), so a row and the levels above it change at one
moment. Until the window has answered, the viewer's own works that this tab already
holds stand for it. A failed read keeps the last numbers and says that they may be out
of date; where nothing can stand for them, the notice says that they are unavailable. A
refusal removes them.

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
keeps its conversation running in every list until a status read that began after
the receipt ([Conversation status](#conversation-status)). The Runs the receipt
names exist by then, so that answer counts all of them whether or not a window
lists them; one of them ending says nothing about the others. A
Room send is confirmed from the server's acceptance receipt (`roomsApi.sendMessage`
`onAccepted` carries its Run ids) before the message is read back, and the surface
starts watching those Runs at the same moment; a failed reread is then reported as
a reread problem (a warning that the message was sent and is reloaded), with the
draft already consumed and its key spent, so the row and surface do not fall idle
and nothing invites sending it twice. A live-input resend is treated the same and
leaves the delivery's resend offer once accepted. A confirmed decision hides only
the reason it answered (that authorization request, or that Run's decision) until
the projection drops it or the Run leaves review. Every other reason stays, and so does
Needs action itself, in every list, until the server's next answer
([One reading per conversation](#one-reading-per-conversation)): a reason not read here
(another approval, a later page) may still need the person. A confirmed stop stays **Stopping…** until the
Run is shown cancelling or ended. A Run command's hint is begun with what it lasts as
long as (`LocalActivityStart.lifetimes`), which `LocalActivityStore` alone watches: the
request scope and the Run's [tenure](../architecture/CONVERSATION.md#multi-agent-activity-strip-and-stop-all)
the command was given under. Until it is confirmed it ends at once with the first of
them, also while the command or its reread is out: a scope discarded or aborted (the
controls now serve another Run or Space, an account change, unmount), the Run refused, or
the last thing in the conversation that named it gone. No late answer or reread confirms
it then, also when the same Run is back, whose own commands have their own hints. A hint
already confirmed no longer goes by them and waits for its result as above. While they
last, an accepted command confirms its hint even when the reread fails.
What the server accepted is a fact of the account, not of the hint: `AttentionStore`
reads the statuses, the personal numbers and the mounted windows anew once for each
accepted command, also when its tenure ended and no hint is left. It does not for a
command that failed, one whose scope or session is over, or one given before the
account's store was closed. For me and the directory
settle each hint separately because they read different windows. A confirmed hint
whose result never reaches a mounted window ends after 30 s; that bound only ends
the hint and never decides a Run or reason.
After selecting a conversation in its source Space, `SessionConversation`
overlaps the message page with the Room or Agent detail read. The detail
still gates display. The transcript consumes at most one matching read,
including on a revisit. The [opening and cache rules](../architecture/CONVERSATION.md#agent-work-opening-and-revisit-cache)
cover Project changes, access checks, previews and full-page replacement.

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
a time) and appends without reordering. The pages belong to the access they were read with: another person or role starts
again from the first, and an open drawer reads a refused Run again when it is given back. Only an authorized empty result says
the work left no files or code changes: a refused or failed read says so (with Retry when it may succeed)
instead of appearing empty. Nothing is synthesized from list summaries.
Summary-only work has no drawer.

`useAgentWorkList` subscribes to the authenticated Shell's `AttentionStore`.
The personal window comes from the user stream; mounted filters/history/cursor
windows are reauthorized with the existing list endpoint by that same store.
Explicit refresh and completed user actions call its `recalibrate`: conversation
statuses, personal numbers and every mounted window are read again together, each
through its own single request, reports still unreported are tried again, and a stream
that is not live is reopened. The page's directory and open detail refresh with it. The store keeps server
groups/counts/cursors (regrouping is [display only](#conversation-status))
and isolates request generations; the page owns no polling loop or stream. List
reading-state reconciliation accepts a mutation response only for the same source
revision (including Run attempt) and a strictly later state version, so a delayed
response cannot mark a newly arrived result read, undo a later manual unread,
or replace a cursor-derived read projection at the same stored version.
Confirmed conversation view receipts update matching message revisions in the
mounted lists immediately. Remaining unread subjects and uninspected child
pages keep their unread indication. An older list or stream window cannot
undo a newer reading version for the same subject and revision.
Opening a conversation is not reading it: nothing about its row, group or numbers
changes until the server has confirmed what was displayed.
<a id="one-personal-answer"></a>
**One personal answer.** The personal rows, their headings, the For me number and the
navigation number show one authorized answer (`AttentionStore.counted`), whichever way
it came: a frame with a page, `/snapshot`, or the first page of the personal list's own
read. So an accepted decision moves all of them together. The server's `as_of` orders
the answers: one read before the answer held changes nothing, whichever arrives last.
A new connection starts over with its own first answer, or one asked for since it
opened; a read still on its way from before it keeps to that order.

- A first page of the list names its state and says its total, as a frame does. One from a
  server released before that brings rows and headings only: unless it counts like the
  answer held, or is all there is, the [number](#the-personal-count) stands until one
  `/snapshot` has said it.
- A frame without a page has counts but no time. If it follows the state held, a work
  past the first page changed, and its counts apply at once; the headings of a list with
  further rows follow with those rows, by its own read. If it names the state
  held, it brings nothing. If this tab has read something else since, nothing tells
  which is later, so `/snapshot` decides; heartbeats that only repeat such an older
  state (one every 10 s) ask at the 2nd, 4th, 8th… of them.
- When a frame moves the numbers alone while `/snapshot` or the list is being read, the
  store reads once more instead of choosing, unless both name one state or say the same.
- Rows read past the first page stay below a newer first page (`laidOver`) until they
  are reread. While several pages are read, new rows wait for the end of that read, or
  of one that took its place, even if it fails; the numbers do not.
- A refusal (403/404) of the list or of `/snapshot` clears the rows of every window, the
  numbers and every conversation's reading, drops all reads under way, and is itself an
  answer: a heartbeat that
  repeats the known version never asks again. Each other window on screen is then
  authorized once by itself. A changed version, a new connection, a
  return to the tab or an explicit refresh asks once each; the first two also when they
  came while the refusal was on its way.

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

`useWorkReading` confirms only what this page rendered: the exact result or reply the
current Run's Turn names (`turnDisplayed`), decisions and authorizations at their
controls (`decisionDisplayed`, never a Turn that merely says one is waited for), and
Task/merge state actually displayed; other message views are the embedded surface's own report through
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
automatic confirmation until a new explicit open. One that says this very version is
already read is no conflict.

What an open confirms belongs to one access: the hook holds an `Opening` (subjects and versions, what was asked,
shown and is still in line, a conflict) from when the work was read under it, first page and further pages, and has none
before. Until then a Run, result or decision that is on the screen already confirms nothing, and Mark unread is
disabled; then whatever is shown reports itself again, against the subjects and versions this access was given. So a
subject the new pages do not name, or name in another version, is never confirmed from the old ones, there and back,
and a confirmation the change of person or role interrupted is asked for again. Versions the person had read by then stay
read, and a manual unread stands. `WorkDetail` and `WorkProgress` read the work itself
again for that access, both through `useWorkPages`: the work and the further pages of its Runs the person asked for are one reading. There is one request
at a time, and a page belongs to the access, the first page and the cursor it was asked for with. Reading the work again
(a refresh, a new version, another person or role) ends a page still on its way, whose late answer or failure is
ignored, and reads as many pages as were asked for, that one included, from the new first page on. An unchanged answer keeps what is
mounted, so nothing below it is read or confirmed again. A page that fails says so and can be asked for again. The earlier copy stays on the screen meanwhile, with the draft in its conversation,
but confirms nothing. What a Run waits for belongs to one asking of
`ConversationRunControls`: this access, this Run, this pause and this attempt. What it
draws and what it reports as displayed are the same answer, so a render that brings
another access or pause has none, until its own read lands. An empty list is an answer:
a `run_decision` without authorizations is shown by its commands. Likewise the earlier
results of a work are confirmed only with a
current result shown for this access and revision (`WorkOutcome`). `WorkRun` shows the page's Run
(`ShownRuns`), so its state and Stop follow a command, a poll or its own read at once,
also while the Turn is still on its way; only the Turn read for the current revision
confirms anything. A Turn that failed to load leaves the Run beside its notice; one
refused, or a refused Run, leaves nothing of the result until an answer asked for since names
the Run again, changed or not (`ShownRuns.restore`, `architecture/CONVERSATION.md`). Undisplayed child subjects and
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
search field and Shift+Tab leaving to Group), `core/navigationScope.test.ts` (Space labels),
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
`RecentConversations.test.tsx` (a slow, failing, unsteady or refused Space beside others
that answer, retry, refresh, Load more, a left Space and another account),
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
complete counts of works that [prompt unread](#when-unread-is-prompted) and eligible keys to the internal query result;
list DTOs remain unchanged. Its announceable signals are derived from every
authorized work regardless of the retention window, each flagged with the work's
current `mine`. `/snapshot` returns the same authorized aggregate as
one silent JSON frame for connection failure recovery. Neither endpoint uses
active Space as authority or exposes message bodies.

A connection emits a silent `attention.snapshot`, then judges the window again on
turns 2,000 ms apart that all connections of one viewer share: a turn is read once,
however many of them there are (`readAttentionTurn`). A connection that is still
reading or draining leaves turns out rather than catching up. Every connection
checks its own identity on every turn; membership and source visibility are
rechecked with the read. A matching source-revision vector permits reuse only within the retention and proposal-expiry
window and while current host workspace waits match; while it does, the turn costs one
statement and no transaction. Complete group/unread counts accompany every live frame. Changed data
sends `attention.invalidation`; only a changed personal display window (items,
cursor or the status of a conversation its works name, excluding as_of/count churn)
carries a page. An unchanged version is not compared page by page. Snapshot/resync
always include the whole one; unchanged data sends `attention.heartbeat` without a page. More than 100 new notices produces a silent `attention.resync`.

A client that sends `x-rainver-attention-changes: 1` gets the changed part of a
window only: `page.items` holds the works that differ from what the connection was
sent, and `order` the `work_key`s of the whole new window, or null when it is the
same list. `page.conversations` is left out while it is what the connection was sent, and
comes whole, also with no work and no `order`, when any of it moved. It rebuilds the window from the one it holds and reconnects if they do
not fit. It is also told of an unchanged window only every 10 s
(`ATTENTION_BEAT_MS`). Clients released before this header validate frames strictly
and get whole pages and a heartbeat on every turn. `/snapshot?known_version=` answers a client
that already holds that version with `page: null`.
Revoked sources disappear on replacement; denied account identity closes with
`attention.denied`. Server shutdown stops polling and lets an already-started
snapshot finish before ending the stream.
A false `write` result is backpressure: the writer awaits drain before another
read/write, keeping at most one pending frame. Abort cancels drain/timer waits.
Post-hijack read/write failures are logged and end the response without escaping
the handler. The immutable reading baseline is initialized once per connection,
not with an INSERT on each reread. No client means no scan, Scheduler, Job or
independent event log. `seq` is per connection,
never a global business cursor. The version covers the whole visible window
(`visible_keys`), not only personal rows, so another person's work reaching its 24
hours is announced too.
A cache miss can still require the full build described above. The two-second
pause specifies the reread interval. How to measure these costs on PostgreSQL, and what
was measured, is in `tools/perf-baselines/README.md` (⑥ Agent attention).

`core/Shell.tsx` mounts `AgentAttentionProvider` for the authenticated account.
It owns the personal collection, mounted filter windows, reconnection and request
generations. Filters cannot change global personal reminder eligibility. A failed
connection marks freshness stale and tries a silent authorized snapshot. Only
a failed fallback adds a list error for this disconnect, so a successful fallback
keeps the open transcript in place. Offline and access denial events still take
effect immediately. A stream without a frame for 25 s (60 s before the first) counts
as disconnected, whatever its socket reports. The provider retries the stream
with capped exponential backoff (5 s doubling to 60 s, equal jitter), reset by
the next applied live frame; online reconnects, while returning to the foreground
reconnects when freshness is not live or no frame arrived for 15 s. Otherwise a
live connection is retained. Conversation statuses are reread either way. Several events
that tell of one return (visible, then focused) within a second are one.

A refused stream (403/404, or `attention.denied`) clears everything read under that access and
sets no timer. It is opened again once for each event that may have brought access back:
a return to the page (visible or focused again), online, the page's Refresh, one more
Space in the membership list, or any other read of this store that is answered. If it is
refused again, it waits for the next such event, so a refusal never loops.
Offline keeps mounted content and
drafts. Subscribers to the same filter share its in-flight read without
queuing another. Reconnect snapshots still reread mounted filters. Ordinary invalidations
coalesce filtered/multi-page list rereads to at most one start per 5 seconds;
explicit refresh and reconciliation bypass that throttle. This is demand-driven,
not a polling timer; disposal cancels deferred reads. A failed window read keeps its
rows and its error, and is retried after 5 s, doubling to 60 s, until one succeeds,
whether or not anything changes. A refusal clears the window and sets no timer: only a changed
version, a new connection, a return to the tab or the person asks again. Returning to the foreground
rereads mounted windows other than the one the stream keeps. Today and Home say when their summary is
the last known one (`useWorkSummary().stale`). When no list listener is
mounted, a replacement personal stream page discards prior pagination, cancels
deferred/in-flight list reads and resets the window to one page. Late list
responses cannot replace that page. If a multipage personal window survives
without a replacement frame, remounting the list rereads its loaded pages with
fresh cursors. A count-only frame that follows the state held still
updates the default window's group totals immediately
([one personal answer](#one-personal-answer)). Denial clears protected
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

**One stream for all tabs.** `attentionUpdates.ts` keeps one stream for all tabs of
the account over
[`TabFeed`](product-shell.md#connections-shared-by-the-tabs-of-a-browser). Hidden tabs take
part, so alerts go on in the background whichever tab holds it. The holding tab
tells the others the version its window reached and the notices that came with it,
and nothing of the window itself. A visible tab whose window has another version reads
`/snapshot?known_version=` under its own authorization, at most every five
seconds, and its conversation statuses at once. A hidden tab reads nothing; back in
front of the person it checks once, whatever it heard. When the stream breaks, every
visible tab turns stale and reads its own snapshot. A tab that is refused leaves
and clears its window; the next one takes the stream over and is judged for
itself. Every tab still sends its own account handle with every read. What
finishes in the moment between two holders is listed but not announced, as after
any reconnection.

`attentionDelivery.ts` uses a per-user Web Lock for one same-origin sound/system
sender and BroadcastChannel for opaque delivered/toasted revision identities
and the person's sound/desktop on/off choice only. No content, permission grant or
active-view hints are broadcast. A held lock is released on account
disposal/tab exit and the queued tab takes over.
Delivered identities are browser memory, bounded to
2,000, and are not persisted business facts. After a visible toast is shown,
the tab broadcasts `{ type: 'toasted', key }` (revision identity only). Other
same-account tabs remove that pending identity and remember it in their bounded
toastSeen set; receiving it suppresses later foreground replay and delivery in
another visible tab. This is separate from sound/system `delivered` identities.
The tab that holds the stream names one visible tab to show each toast: itself when
it is visible, otherwise one of the others. Side-by-side windows therefore show it
once. During a change of holder two can, so cross-tab deduplication stays best
effort, not an atomic guarantee. The Web Lock remains for sound/system delivery only.
All other tabs do not record a local toast as shown; up to 100 new identities wait
in account-local memory until they are visible, or until the tab that showed them
says so. A tab that becomes visible first reads its window, which says what was read
elsewhere meanwhile. Before flushing, the provider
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
Already open objects still receive new-revision alerts. A gap in this tab's own
stream, denial and account disposal clear pending identities; taking the stream over
from another tab does not. They contain no message text and never change
reading state. An enabled background desktop/sound alert and a later in-app toast
are deliberately separate channels; `delivered` alone does not consume the toast,
while another tab's `toasted` does. Without Web Locks (they need a secure context)
sound/system delivery is disabled with explanatory copy, and the stream and shown
toasts are still shared. Without BroadcastChannel, or when its creation is refused,
each tab holds its own stream and in-app deduplication is per tab. No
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
live SSE membership revocation and complete-candidate cost;
`agentAttentionProjections.test.ts` covers how long a projection is kept and within which
bound. Web Provider,
coordination, recovery and API tests live under `apps/web/src/modules/agent_work/`
(`attentionUpdates.test.ts` for several tabs), and `shared-streams.browser.mjs`
checks real tabs over HTTP/1.1;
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
7. Check missing Web Locks and missing BroadcastChannel degradation, explicit enablement,
   refusal/revocation of sound/desktop permissions, background throttling and sender
   exit/handoff. Background desktop and later in-app toasts are separate channels.
8. Logout/account replacement clears prior content/pending identities; late callbacks
   do not refill. Revoked Room/Space/Run access removes previews/actions and hidden
   children. Leave the default notification policy unchanged pending device results.
9. Two side-by-side windows show one toast; switching tabs/repeated frames do not
   replay it. Close the window that holds the stream and check that the other goes on
   hearing results. A change of holder stays best effort, not an atomic guarantee.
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

Run from the named package, with Node 26. Persistent tests use shared real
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
pnpm exec vitest run src/modules/agent_work src/lib/tabFeed.test.ts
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
