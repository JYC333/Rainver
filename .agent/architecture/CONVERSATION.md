# Conversation

How a conversation is stored, how an Agent's turn is read back out of it, and
which component owns each of those.

## Managed runtime upgrades

Managed CLI package updates retain the Conversation and its native session in the
same Host/runtime managed HOME. Host capability settlement updates live Profile
and active/reset Host-thread installation pointers atomically; it changes no
workspace, account, provider or backend snapshot. Each new Run freezes the current
concrete version and previous Runs retain theirs. Saved ACP model choices are
reconciled against the updated option catalog. A native session that cannot be
loaded follows the existing explicit session-reset recovery rather than discarding
Conversation messages. See [Hosts](../modules/hosts.md).

## Models of several accounts

Where the accounts of one CLI copy list different models, the model menu of a
Room conversation shows them as one list (`AccountModels.tsx`; server rules in
[rooms](../modules/rooms.md#conversation-accounts)). Models every account has
come first without a heading. With two accounts the rest stand under a heading
naming the account that has them; with more, under one heading that names none.
A row never names an account. Under automatic choice each can be chosen
directly. Under a fixed account, a model it lacks opens a confirmation that
names the accounts offering it; the saved model stays until the person confirms.

## Opening a Conversation

Execution preflight reuses the participating bindings, visible Agents' Host
threads and Profiles within the request. An initialized Conversation reads
the saved selections and checks modes against the pinned Profile's Host
capabilities. Saved model choices survive a missing catalog entry and receive
live validation at launch. This summary does not fetch provider model lists.

The direct and Room composers request local capabilities for a bound Session
on open. Opening model settings fetches the full catalog. Unbound drafts keep
the full catalog for initial selection. Each request still checks Session,
Agent, Project and provider access. `conversationConfigOptions` never
synthesizes a `default` choice onto an empty model select option, and a real
`default`-only list is never treated as switchable model options. When a native
`acp_cursor` Host capability probe temporarily reports no switchable concrete
model options (empty catalog, mode-only, empty model options, or `default`-only),
display, preflight, and `conversation.session_config.save` may supplement them
with the bounded model select option observed during the latest completed native
Run of the same Space, Session, Agent, user, Host, runtime, installation,
version, copy generation, and hashed account scope (pinned at Run launch time so
a mid-Run re-login discards the observation, bounded to 24 hours, and
invalidated by server-only bounded per-copy `copy_auth_changed_at` watermarks
stripped from Host API responses, copy replacement, or thread closure). When a
native Cursor conversation already persisted a legacy variant (such as
`default[]`) and the parameterized model list recovers with concrete choices,
Conversation settings keeps that saved value with a compatibility note (not a
retirement warning), allows switching to any advertised model, and
`conversation.session_config.save` preserves the exact already-persisted legacy
variant when saving another option (such as `mode`) without relaxing validation
for any new or changed model value. `mergeSessionConfig` retains a persisted
model selection even when a partial catalog includes a same-id `model` option
with empty `options: []` alongside `mode`, so saving a non-model edit before or
after recovery (including across a transient `503`) submits the stored model
verbatim without substituting `default` or guessing a model. Display, manual
Retry, and automatic recovery share one `isModelListTemporarilyUnavailable`
predicate scoped to native Cursor (leaving bound Model Providers and other
runtimes unchanged). While settings remain open with a temporarily unavailable
native model list, both `ChatPanel` and `ConversationSurface` perform bounded
backoff retries (`1.5s, 3s, 6s, 12s, 15s, 20s`, 57.5s total across 6 attempts,
leaving headroom past the Host's `15s × 2` capability sampling interval plus
probe latency and timer drift without increasing polling density or Host
frequency; plus manual Retry and tab-focus recovery) that ignore late responses,
keep the same-scope recoverable catalog and unsaved edits across transient
5xx/network failures (such as `503`), clear state and stop recovery on
permission/access refusals (`401`/`403`/`404`/`4xx`), and clear/abort on
identity, Space, Room, or conversation changes.

## Additional input during a turn

An authorized Room sender can use the ordinary composer to add input to a
compatible active turn. The live input command targets the current physical
Delivery only when the active wrapper supports idle-safe steering. The server saves a canonical user message
in the current conversation (linked to the same Run), appends a pending
`run.live_input` command event and compiles a fresh Runtime Context Delivery.
Only that pending command, original binding and current attempt can authorize
an additional current message; the immutable original trigger is unchanged.
Current membership, message authority, Setup and execution-control checks still
apply. Skill mounts/tool grants cannot expand on an already running process.
Acknowledgement and outcome are recorded; unconfirmed input is never retried
automatically. Under the person's latest message, and any added to running work,
`MessageDeliveryState` says whether it is on its way, arrived or did not arrive
and why; the strip above the composer keeps only what needs them. Ended turns refuse injection and
ordinary Room FIFO stays intact.
The process-local channel shares cancellation's worker-affinity requirement.

In a Room, ordinary Send uses this channel when
the message's existing route reaches exactly one active Run that the sender
may steer and that can take text. That Run may be running or parked on
`agent.wait_for_results`, and may be a Rainver-delegated child. A parked Run
is woken for the input at once where its Host can run it beside its working
Agents; otherwise it keeps the input (`deferred`) and receives it with the
waited results (`delivered_with_results`). Its sender's standing is checked
again either way. Several matches ask the person to choose; a chosen Run that can no
longer take it is refused, never silently sent ordinarily; no match keeps the
ordinary send or queue. See
[Rooms](../modules/rooms.md#ordinary-send-into-an-active-turn).

Runtime auth/compaction/native retry and declared native subagent transitions
appear as localized informational activity. Account details are omitted. Native
children are distinct from product Agents: their text is not the parent's
answer and their declared running/background work retains the runtime lease.
Stop uses the existing whole process-group cancellation path.

## The message tree

`messages` is a tree, not a list. Every message carries `parent_message_id`,
and `sessions.head_message_id` names the leaf the conversation currently ends
at. A linear conversation is the degenerate case: each message's parent is the
one before it, and the head is the last.

The tree exists so a message can be edited, resent or regenerated without
destroying what came before — those actions are a later plan, but the fields
they need are here, because retrofitting a parent pointer onto a conversation
that already has history is the migration nobody wants to run.

Reading the visible path is the operation that has to be cheap, since every
page of every conversation performs it. Two materialized columns make it a
prefix match rather than a walk:

- `path_depth` — how deep this message sits.
- `branch_path` — the path from the root, as a sortable string.

`visibleMessagePathSql` (`modules/sessions/messagePath.ts`) is the one place
that knows their encoding. It uses `starts_with` rather than `LIKE`, because a
branch path can legitimately contain `%` and `_`. The prefix match is flat.
Do not walk the conversation with a recursive query on each page.

`uq_messages_branch_position` keeps two concurrent appends from claiming the
same position. `lockConversationForAppend` takes the conversation's lock as its
own statement before the insert, and `withBranchPositionRetry` retries with
jittered backoff — both because in READ COMMITTED a statement's snapshot is
taken *before* it waits on a lock, so the loser of a race would otherwise
compute its position from a view of the tree that is already stale.

`messages.run_id` links an assistant message to the Run that produced it. It is
a real column with a partial unique index (`uq_messages_assistant_run`), so an
assistant message is 1:1 with its Run. `metadata_json.run_ids` is the separate
Room fan-out case, written only onto the dispatching message — a person's
message, or the system row a continuation writes — when one send addressed
several Agents.

## Voice drafts

The instance administrator selects a provider and compatible model under
Instance Settings → Voice transcription and enters its API key. The server
registry publishes supported provider and model options and dispatches
transcription to the selected adapter. Groq currently offers Whisper Large V3
and Whisper Large V3 Turbo. Existing settings default to Groq and Whisper
Large V3. A model change keeps the provider credential. Switching providers
requires that provider's credential before enabling transcription. The instance starts with transcription disabled. Saving a key
and enabling transcription makes the microphone available across Spaces in
writable shared Web composers on supported secure browser origins. Reopen an
already mounted conversation to refresh button availability. The server checks
the instance switch before buffering audio and again before calling Groq.
Per server process, one upload or transcription can be active per account and
four across the instance. The rolling minute allows six attempts per account
and sixteen across the instance. The server needs direct HTTPS access to Groq.

The browser records WebM, Ogg, or MP4 audio and uploads it only when recording
ends. Recordings stop after five minutes and uploads are capped at 10 MiB.
The authenticated `GET /api/v1/conversation-inputs/voice` returns
`{ available }`; the personal Assistant reads the same body as
`conversation_inputs.voice`, attributed to the `server_setting`
`system.voice_transcription` ([Agents](../modules/agents.md)). The corresponding multipart `POST` accepts a single
`file` and returns `{ text }`. The Groq adapter sends audio to its fixed
transcription URL with the selected model and a 45-second timeout. Audio stays
in memory during the request. While recording, the composer shows live
microphone levels. Clicking the left half or reaching the five-minute limit
ends recording and appends the final text to the editable draft, with focus
restored to the editor. Escape cancels the active recording or transcription
and keeps the conversation and its draft open.
Clicking the right half (Send) or pressing Enter with focus on the recording
area ends recording and, once the final text is
available, submits it with the existing draft through the regular conversation
send flow without inserting the transcript into the editor. Room routing and
audience confirmation carry the transcript with the send attempt. A failed send
can return the unsent transcript to the draft for recovery. The usual send
permissions and attachment checks still apply. The default recording shortcut
is Alt/Option+Shift+V. It works in the focused conversation and also without
editor focus when only one conversation is visible. Agent Work uses its open
detail when focus remains on the surrounding app controls. Dialogs, menus and unrelated
text inputs keep their own keyboard handling.
Settings → Keyboard shortcuts captures and tests a replacement from keyboard
events in a focused dialog. Standalone modifiers fire on release only when
pressed alone. Tab and Escape remain available for dialog navigation and
cancellation. Bindings and explicit disabled/default choices are stored under the authenticated
user's account on the server. The tab clears its in-memory copy on account changes
and reads the active account's preference before enabling the shortcut. On small touch screens,
a separate control switches between the compact keyboard editor and a
single-row hold-to-talk control. The editor is hidden in hold mode, retaining
its draft for the switch back.
Releasing a press sends after transcription; sliding up before release or a
cancelled touch discards the recording.

Transient transcription failures retain the last recording in memory and
offer a manual retry or discard. The retry reuses the same audio and original
draft/send intent; it does not start the microphone again. Session termination
and discard release the audio.

Confirmed voice sends survive in-app navigation while transcription or cleanup
is in flight when the composer has a continuation destination. Writable Room
conversations (including Project sidecar and Agent Work), existing direct and
notebook sessions, and writable Source Goal discussions use the same recorder,
retry and detached Shell bar. The bar shows the original conversation, duration,
and live waveform, and offers discard, append to the original draft without
navigation, or send. Destination adapters recheck access before detached upload
and submit through the corresponding existing command with the original Space
and conversation bound. Cross-page sends contain only the transcript and
preserve the existing typed draft. Room destination sends use the ordinary
queue. A refused send preserves the transcript for copying or retrying.
An unknown outcome is retried with the original key. Closing the tab or
changing accounts ends the in-memory session. Direct and notebook composers
without an established session still handle their first voice message locally.

Instance administrators can enable light transcript cleanup and select a chat
API provider and model they own in their personal Space, in Instance Settings
→ Voice transcription. Saving the binding authorizes only this feature to
spend the credential, through the provider's home Space. An active admin,
personal Space ownership, enabled home grant, API key and model are checked
again before sending. The requesting Space controls egress. Cleanup uses the
versioned `system.voice.transcript_cleanup` prompt and the existing model
credential authorization and metering path. Only the transcript and prompt
are sent to the cleanup model, subject to the Space's external egress policy.
When the instance setting has cleanup enabled, the read-only preparation
(policy, binding, Space egress and Prompt) runs alongside the transcription
request. The model is called only after the full transcript arrives. A failed or
cancelled transcription cancels preparation and never calls the model.
Authorization and configuration are checked again at send time.
Cleanup makes one attempt for at most 1,200 characters with a fixed
four-second deadline. The deadline starts when the transcript arrives and
includes any preparation still running. This is a user wait limit and a trial setting. Compare
latency samples within the same configured model before tuning it. Longer input, unavailable models and
implausibly short or long output, and JSON or fenced wrappers fall back to the raw transcript. The HTTP
request returns one final draft fragment. The completion log records
recognition, cleanup and overlapped preparation durations (`cleanup_prepare_ms`).
Audio and draft content are never included in cleanup diagnostic logs. Caller cancellation and the cleanup
deadline do not count against credential health. The built-in Prompt is
registered by the normal startup seed. Until seeded, cleanup uses the raw
transcript.

Reuse / Dependency Check: reuse the conversation composer and account-scoped
HTTP transport, the gateway's multipart parser, the admin instance settings
operation, scoped settings store and credential encryption. The instance setting
stores the provider selection, model and encrypted key. Admin responses
expose the selection, supported options, enabled state and key presence.
Only the transcription transport resolves plaintext. The cleanup stage reuses the Prompt Library and existing Provider task policy and completion APIs. Browser MediaRecorder
and server Fetch/FormData cover this request. Adding a provider requires a
server adapter and its model list, with no browser recording changes.

## Long message drafts

A paste of at least 1,200 characters or 16 lines after trimming surrounding
whitespace appears in the attachment area next to images, with a dialog for
editing and an explicit remove action.
The inline editor stays available for instructions and mentions. On send,
the pasted text follows the typed text and, for directly addressed Room
messages, extends the final addressed segment. Draft storage keeps the pasted
text separately. Room sends have no separate character cap on message text.
The request size and the selected runtime's context capacity still apply.
Sent and queued user messages that meet the long-paste threshold show a
compact preview with a read-only full-text dialog. This also applies to
historical messages. Image attachments remain separately visible alongside
the message text and are loaded through the authenticated media endpoint.
The inline Room editor starts at one text line with enough vertical padding
to balance the controls below it. The shared direct-chat textarea uses the
same padding. Each
wrapped or explicit line increases its height until it reaches the smaller of
30% of the dynamic viewport height and 10rem. Deleting text shrinks it again.
Main and additional private Web chats show the current chair and members in the composer.
Send and Enter apply a typed [participant instruction](../modules/agents.md#participants-and-waiting-messages-in-private-web-chats)
directly. Pasted and voice drafts retain their ordinary message treatment across reloads. Waiting messages live in the server queue,
outside every Agent transcript until release. The owner sees a chronological
view across the private participant Sessions. Model continuity remains local
to each individual Session.

The Personal Assistant reads its conversation immediately after a send receipt. A periodic read started before that receipt cannot replace the new transcript or schedule an additional poll.

Direct chat and Personal Assistant share a textarea with the same limit. Its
placeholder stays on one line even in narrow panes. The textarea uses
native content sizing when available and otherwise measures the wrapped draft
on edits, restoration and width changes. Longer input scrolls inside the editor. The separate control row can wrap, and selected attachments
add their own preview area above the editor. Room transcript padding accounts for
the scrolling gutter so its message rows align with the input frame.

Reuse / Dependency Check: reuse the shared attachment area, draft storage
and Radix Dialog and Textarea controls. Sending still uses the existing
message text and recipient segments. No dependency or wire type was added.

## Explicit Skill inputs

Both direct and Room composers support `/` and `@` Skill selection. The typed
input part stores `skill_package_id`, `package_hash` and an authoritative
display name, with four distinct Skills per message. It is saved in
`message_input_parts`. Selecting a Skill inserts `/display_name` at the current
input position in both composers, rather than adding a separate attachment row.
The Room composer holds it as an inline atom like an `@Agent` mention; the
direct composer highlights it behind its textarea, and Backspace/Delete beside
it removes the whole reference.
Editing away that reference removes its typed selection; typing the name alone
does not select or authorize a package. Restored older drafts append their
previously separate selections to the text. Message history keeps the inline
position, while older messages without inline references retain visible chips.
A Skill-only turn is
valid, including a Room segment that is only its `@Agent` address. Every
recipient of the effective route — the addressed Agents, or the manager when
the message is handed to it to arrange — is checked against the effective
package binding before send.
Retries reuse the original message selections and revalidate current authority.

A successful send clears the draft for its destination. A Room preflight
that allocates the first Session may also consume the new-conversation draft.
Leaving a conversation releases local previews and cancels unfinished uploads.
Completed uploads stay available to the draft until sent, removed or expired.
The authenticated media endpoint lets only the uploader in the original Space
retrieve pending, unexpired bytes. Claimed media follows the message audience.
Draft text can be saved while attachment checks are pending. An attachment
that could not be verified because of a temporary read failure stays in the
draft and remains subject to the ordinary send-time checks.

Browser drafts persist only opaque references; asynchronous attachment
validation restores each untouched field without replacing new text or Skill
selections. Runtime Context renders the canonical selection descriptors and
separately authorizes original file delivery; files are not hydrated as normal
image/file attachments or injected from client text.

## The turn projection

A Run's work is recorded in one of two logs: `run_events` for a managed Run,
`host_thread_events` for one that executed on a paired machine. Which of those
a turn lives in is a fact about the backend, not about the conversation, so no
client is told.

`modules/runs/turnProjection.ts` folds either log into one ordered
`TurnPart[]` — `text`, `reasoning`, `tool_call`, `plan`, `diagnostic`,
`action_preview` — and `turnReadModel.ts` assembles a `RunTurn` from it. The
host fold follows Zed's ACP thread semantics: message and thought entries keep
protocol order, while `tool_call` and every later `tool_call_update` upsert one
entry by `tool_call_id`. Pending, running and terminal updates therefore never
become separate rows. One pure fold, two sources.

Each part carries `started_at`, the `created_at` of the first row that produced
it; an update never moves it. Prose is recorded in the pieces it was written in,
so a text part also lists `marks` (offset and time) where later writes continued
it: every distinct time, however close, because a message can fall between any
two. The log holds prose by the line, so that is at most one per line. The time is when the row became readable: prose held
until the next step or the end of an isolated workspace Run is dated by that
release. A saved reply cut from the log keeps the time of its text. Parts no row
recorded (live deltas, a reply only the message holds, Proposal cards, a
synthesized failure) have none.

A notice the server itself raises reaches a turn as a code, not prose: the
host `status: run_quiet` silence notice becomes an `info` diagnostic with
`error_code: "run_quiet"` (an English `text` fallback for other clients), and
`ConversationTurn` words a known code through i18n
(`conversation_ui.turn.run_quiet`) in the reader's language. Raw stderr is
redacted, stripped of terminal control sequences and projected with
`visibility: debug`; adjacent lines are combined and duplicate lines omitted.
The conversation exposes these through a separate diagnostic-log disclosure.
ACP session notices retain the runtime's severity and readable guidance.

ACP tool lifecycles are correlated once at the adapter boundary by
`runtimeAdapters/acpToolCallLifecycle.ts`, shared by the thread and semantic
event normalizers. Every newly persisted tool event has a trace-local id, and
an update whose provider start was absent is preceded by an inferred start.
Before either normalizer sees a call, `runtimeAdapters/privateToolCalls.ts`
reduces a call of a private action (currently `source.gmail.monitor.propose`)
to its id, status, kind and the action id as title, so its arguments and
result are never persisted or streamed. Its call-id tracking is bounded per
session; once a private id has been dropped, an update for an id it cannot
confirm as ordinary is reduced too (without a title), and a private call stays
reduced for updates after its terminal status. Updates without a call id
cannot be attributed: once a private call without an id has been seen, every
later id-less update that does not itself name a private action is reduced to
its status and kind (no title) until the session ends; an ordinary id-less
start still passes through and does not end this.
A call also matches when any of those fields or its `locations` names the
action id with `.`, `_` or `-` separators, so a file-viewing call that opens a
Host-saved browser capture (`browser-page-use-capture-<uuid>.png`) is reduced
with its image output. A capture file name in an update's content (text or
diff paths), raw output, `_meta` or top-level `error` also reduces that update
and every later update of the call as `browser.page.use`, so a runtime that
reports the path only in its output does not persist the path or the following
image output. Because a runtime may send a call's image output before naming
the file (or never), any update carrying image data (an image content block or
MIME type, a data URL, or base64 PNG/JPEG/GIF/WebP bytes) is reduced without
a title and keeps its call reduced; a later path then titles it. When an
update is reduced, the thread projection drops that call's cached output
snapshot, so text presented before recognition is not presented again with
the reduced row, and the row's stored tool details carry an internal
`presentation_reset` marker. The turn projector (the same one behind live
frames and replay) then replaces that tool card's name, input, output and
details with the reduced row's instead of keeping earlier values, and never
copies the marker into a `TurnPart`; an ordinary update's missing fields still
keep the card's earlier values. A pending or running update (or start) that
arrives after a call's terminal status is ignored, except when it is reduced:
then it is persisted with the call's terminal status, so the reset clears the
finished card without reopening it, and a repeated identical update is not
persisted again. Text output an ordinary-looking call sent
before its path appeared, if it carried no image data, stays in its earlier
history rows, though the card no longer shows it.
The projection retains read compatibility for older rows with missing starts
or null ids, but incomplete trace metadata is never presented as a tool
failure; only a provider-reported failed status is one.

Tool output is displayed separately from the provider-reported failure status;
ordinary output and warnings do not become error messages just because a call
failed. A command with a reported nonzero exit has a neutral "Command returned"
summary; its exit code and explanation are available in the expanded details,
since the code alone does not establish a failed turn. Tool failures without
a reported process exit code retain a tool-level failure label. Consecutive tool
calls of any kind share a collapsed activity group showing only the latest call
and its status. Expanding shows every call in order, with individual details
available separately. Visible prose, plans and notices separate groups; live
updates retain the group's disclosure state. Grouping does not change recorded
success/failure status.
Host command summaries preserve a reported numeric exit code outside
the bounded output text. Output snapshots retain up to 16,000 characters,
keeping the beginning and end with an explicit omitted-middle marker. Input
and output summaries pass the canonical `redactSecretPatterns`
(`runs/evidenceRedaction.ts`) before they are bounded and persisted. Command
summaries carry a truncation flag; the browser also labels older summaries
ending in an ellipsis as incomplete, without inventing lost output or exit codes.
An empty command result is described as no reported output, not as the reason
for failure. Existing stored command JSON summaries are rendered as readable
output and exit metadata rather than as an error JSON blob. Parameters retain
up to 8,000 characters with an explicit truncation indicator.

`hosts/acpToolPresentation.ts` normalizes structured output and the ACP v1
`terminal_output`, `terminal_output_delta` and `terminal_exit` extensions for
all runtimes. `host_thread_events.tool_details_json` retains readable titles,
programmatic names, exit/signal/error details, file locations and bounded,
redacted per-step diffs. Missing patch fields preserve earlier observations.
An explicit content replacement clears removed diffs. A final formatted-output
snapshot supersedes streamed fragments; unfinished output lines keep bounded
raw context in memory so credential masking spans chunk boundaries. Output
lines longer than 256,000 characters are omitted with a truncation marker.
Output-only updates are coalesced within 250 ms; completion and final flush
retain the latest snapshot, including when execution throws. Turn reads fold
output-only snapshots per tool before applying their event limit, so streamed
output cannot crowd the final tool result out of the turn. A terminal reference alone grants no execution or
file-read authority. Runtime-reported diffs explain a step; the Host's final
workspace diff remains the review evidence for the resulting workspace.

### State is decided once, on the server

`turnReadModel.turnState` is the sole authority for which of the four states a
turn is in, and clients render `turn.state` without re-deriving it. The
derivation needs facts a client does not have:

- A `degraded` Run can still carry a complete reply — the status records a
  non-blocking warning — so it maps to `done`, not `failed`.
- A chat Run reaches `succeeded` several steps *before* its reply is written,
  so only the log's own `chat_completed` event may say a chat turn is done.
  Reporting `done` earlier sends a reader to fetch a reply that does not exist.
  The same successful/degraded chat also retains the conversation turn until
  that marker, so a new human message or queue release cannot insert its
  trigger before the earlier reply and continuity are published. Existing
  same-group recipient/handoff progression keeps its lifecycle-owned admission;
  failed, cancelled and orphaned Runs still release the turn without requiring
  a marker that recovery may never have written. A finalization that keeps
  failing is retried a bounded number of times, then completed as `failed`
  with its error, so it cannot hold the conversation for good.
- `waiting_for_review` is `blocked`: stopped, waiting on a person, resuming
  where it left off once they decide. Not `working` (nothing is happening) and
  not `failed` (nothing went wrong).
- A queued `waiting_for_quota` hold is also `blocked`, with `blocked_on = quota`.
  Execution-time recovery has persistent automatic/pause controls in the
  transcript and fixed activity bar. It leaves the conversation
  turn free for new messages; a new user message pauses the old automatic
  continuation until explicitly renewed. See the recovery contract in
  [Runs and outputs](RUNS_AND_OUTPUTS.md#attempts-cancellation-and-supervision).
- A turn that ended on the runtime's own question is `done`, not `blocked`
  (`modules/runtime-adapters.md`, interactive requests). The ACP controller cancels the vendor's
  interactive prompt, the Run succeeds with `output_json.asked_user`, and
  `chatTurnFinalizer` writes the question (options as a bullet list, after
  anything the Agent said first) as the reply with
  `metadata_json.awaiting_answer = true`. Nothing is held open: the answer is
  the person's next message, into the same vendor session, and a serialized
  chain or discussion proceeds as after any reply. The web shows "waiting for
  an answer" under such a reply (`AwaitingAnswerMarker`).

A client that re-derives state from the Run's status gets `degraded` wrong.
Do not re-derive `turn.state` on the client.

### Reading a turn back

Two clients need a settled turn from a saved reply, and both go through
`modules/conversation/settledTurn.ts`:

- `settledTurn(turn, state, text)` (`apps/web/src/modules/conversation/`)
  uses the saved prose as authority. A complete Host trace whose concatenated
  text matches that message retains its text/tool boundaries; a partial trace,
  changed finalizer reply or managed turn falls back to the saved text. The caller passes the state,
  because only the caller knows what settled — a reply row is not proof a turn
  is over, since the server writes one at the pause too.
  Completed turns fold earlier prose followed by tools or plans into the existing
  work disclosure. The last prose block always stays visible, including when no
  closing reply followed the work. Active, failed and blocked turns keep progress
  visible. A Room turn parked on other Agents shows its waiting status and a
  collapsed disclosure of the available earlier turn, using the shared renderer.
  Tool details default to collapsed while live prose stays visible; opening
  a tool does not open the completed turn’s work disclosure. On successful
  completion, earlier prose and tools fold even if a tool was opened while working.
  This presentation never infers message boundaries from sentence text,
  exposes reasoning, or changes the durable assistant message.
- `readBackTurnState(state, blockedOn)` settles a `working` turn read from
  history to `done`, since the message is written before `chat_completed` lands
  and a read is not a stream: nothing else would ever correct it. A `blocked`
  turn with `blocked_on === 'workspace'` (queued behind another writer of the
  directory) also reads back as `done`; any other `blocked` is kept.

## The turn stream

`modules/streaming/turnStream.ts` serves one snapshot followed by a frame per
change: `turn.part_appended`, `turn.part_updated`, `turn.text_appended`,
`turn.state_changed`.
While socket writes await drain, the stream skips new poll batches. It closes
if the backlog persists for 30 seconds. A reconnect starts with a fresh snapshot.
The connection folds the latest attempt in ascending event-index pages up to a fixed log watermark.
Subsequent polls project appended rows. A new attempt or host-thread binding starts a fresh fold.
The complete turn includes events beyond the first 2,000 rows. Viewer-specific cards and access are read afresh.
Both managed and Host event logs index `(run_id, event_index)` for cursor reads.

Queued delegation snapshots may carry `queue_wait_reason` for parent execution
or delegation admission. The same scheduling reader supplies `agent.list_runs`.
State frames update or clear this reason even while `state` remains `working`;
the transcript and activity strip share the localized waiting label.

Text arrives two ways. A managed Run streams prose as deltas that are never
persisted, folded here into a trailing `text` part at `STREAMED_TEXT_INDEX`
(past any index the projection can produce) and republished as updates; a host
Run persists its text, so the same part arrives through the poll. Either way
the client sees one growing `text` part, and is told explicitly when to drop
the streamed copy.

A client that sends `x-rainver-turn-text-appended: 1` gets only what a text went
on with (`turn.text_appended`): live prose, saved prose with the `marks` added to
it, reasoning and diagnostics alike. Whatever else changes goes out as the whole
part (`partChange`): one the client does not hold, a withdrawal, a rewrite such as
the final reply being cut out of the prose it ended. After a mid-stream snapshot,
which replaces all a client holds, the live prose goes out whole again. The web
client folds the frames in `api/turnFrames.ts`. One that does not fit what it holds
ends the connection like a broken one, and the next begins with the whole turn.
Clients without the header get whole parts, and this client reads those of an older
server the same way. A 10,000-character reply written in 53 s takes 98 KB instead
of 3.05 MB from a managed Run, and 48 KB instead of 1.03 MB from a host Run.

Reuse / Dependency Check — the header follows `x-rainver-attention-changes`, and
`followTurn`'s reconnect is the only recovery. A reply grows at its end or is
replaced, so comparing prefixes of the parts the stream keeps anyway is enough; no
diff or patch library was added, and the response stays uncompressed.

`turnDiffFrames` is pure and separately testable, because this is where a
client's view can be corrupted and the failure mode is a frame sequence rather
than a network condition. A part that changed *type* at its index means the
list was reindexed rather than extended, and the whole snapshot is re-sent —
smaller to reason about than asking a client to reconstruct an order it cannot
see.

The stream sends the settled state before it closes. A `blocked` turn is the
deliberate exception: the server holds that stream open, because the turn
resumes where it stopped once somebody decides, so it waits at human pace and
an idle timeout on that connection is the ordinary ending rather than a fault.
A client that treats a blocked ending as an error drops the one turn carrying
the approval link.

The server writes an SSE keepalive comment on every turn poll, even when no
part or state changed, so long commands and approval waits do not leave the
response idle. Comments do not change the turn cursor or create transcript parts.

A hidden tab streams no turn. It takes them up again when it is shown, from the
current snapshot. Over HTTP/1.1, where every stream keeps one of the browser's six
connections, one turn is streamed for all tabs: the newest one in the tab the
person last worked in. The others are read every 2.5 s
(`GET /runs/:id/turn?held=`, `followedTurn.ts`): the turn as its stream would show
it, a managed Run's live prose included. `held` names the leading parts the reader
has that have come to rest, and the answer goes on after them (`parts_from`); when
one of them changed, all parts are sent again. State and cards are judged on every
read, and access is checked again right before each answer leaves, as before every
write of the stream (`runs/turnAccess.ts`). Without `held` the route answers the
recorded turn only. Over HTTP/2 or later every visible tab streams each of its turns.
The browser says which protocol its latest API answer came over
(`api/turnConnections.ts`); an address or a setting does not, and an unknown one
counts as HTTP/1.1. Turn text is never passed from tab to tab.

A dropped connection is not the turn ending: the Run keeps going on the server.
The Project Agent chat opens as soon as the Agent loads; the Project name and list-membership hint hydrate independently of the transcript.

Direct chat follows its turn with `followTurn` (`apps/web/src/api/conversation.ts`).
It opens the stream again after a network failure, a 5xx, an ending before
`done`/`failed` (including one while blocked) or a stream that closed without a
frame. Each new connection starts from a fresh snapshot. The follow ends only
on the server's settled state, a 4xx refusal or cancellation; no number of
broken connections makes a turn failed, because a person shown a failure sends
the turn again. A 401, 403 or 404 leaves the note alone: the words and steps shown
so far are taken away (`brokenSettlement`), as a Source goal and a Room do with
theirs, and the Run is refused to the page (`ShownRuns`), as is one whose unanswered turn
is refused when the conversation opens. Anything else says nothing about access, so what was shown stays.

The reverse holds as well. What the panel read of a Run (a history turn, the frames and ending of a turn it
follows or has sent, a reply not saved yet) carries the page's access to that Run (`ChatMessage.access`),
and lasts as long as it. When a card or control beside the panel is refused the Run, its follow ends at once:
the placeholder, a decision waited for and the hold on the composer go, and no turn, frame, ending or reply that
still arrives is shown, reported as viewed or followed. A message the conversation saved keeps its words, since those
are the conversation's to give. A sent message stands as accepted, with its receipt; only the stream
behind it is ended, never the command. Other Runs of the panel go on.

The wait
between connections doubles from one second to ten and starts over only when a
connection brought news: a frame after its opening snapshot, an opening snapshot
that differs from the previous one, or a connection that stayed open for fifteen
seconds. An opening snapshot alone is not news, since every connection sends one.
The browser coming back online ends a wait at once. After three connections in a
row without news the panel says once that it is still retrying. The keyed turn
command is never resent by the follow.

Every reader of a turn stream (`readTurnStream`: the direct-chat follow, the
Room surface, Source and Topic progress) stops at the first settled frame —
an opening snapshot or a state change that says `done` or `failed` — and
cancels the body. The server sends nothing after it, so a connection that
breaks between that frame and the close still ends the turn as the server
settled it, and the follow does not reconnect: a refusal on such a reconnect
would otherwise show a finished turn as failed.

How a turn ended and reading its saved reply are separate. Once the stream
says `done`, `readTurnReply` reads the conversation's messages for the reply,
again after a broken connection or a 5xx, and a few times while the row is
absent. A refused read is a `TurnReplyRefusedError` carrying the server's
`state`: a done turn stays done with what was streamed, a failed one stays
failed with its own error diagnostic as the reason, and the panel reports the
refusal through `onReadError`. A send and a followed turn settle the same way
and both carry the reply's cards, output ref, produced Artifacts and Gmail
result.
A `verification_failed` chat Run keeps its reply but is published `failed`
before `finalizeChatTurn` saves it, so `loadRunTurn` (`chatReplyPending`)
reports such a turn `working` until `chat_completed`; the terminal-chat sweep
bounds that wait. Other failures save no direct-chat reply and read `failed`
at once.

Reopening a direct conversation reads the newest Run of every person message
that no reply names — its own Run or its latest retry, for up to the twenty
newest such messages. A retry of an earlier failed turn is recorded on that
earlier message, and a turn held on quota hands the conversation back, so the
last message alone does not say whether something is still running. A turn
the server reports as failed is shown on the person’s message through its Run
controls, even if there is no persisted reply. Other turns are followed,
and every followed turn holds the composer for itself until it settles. A Run
is followed once per request lifetime. Retries use the same path.

A send or a retry whose outcome the client did not learn — no answer, a 5xx,
or `idempotency_in_progress` — keeps its idempotency key: sending the identical
request again replays the recorded receipt instead of starting a second Run
or, for a first message, a second conversation, and replaces what the earlier
attempt left on screen. Any other answer is the server's refusal, which is
kept against its key, so the next attempt uses a new one
(`isCommandOutcomeUnknown`). A changed draft is a new submission. The direct
panel keeps one key per unconfirmed submission, by request fingerprint (Space,
Agent and the whole request, conversation included), so trying another draft
in between keeps the first one's key; a key leaves when the server accepts or
refuses its submission. The keys live as long as the panel, which is keyed by
Space, Agent, destination and viewer. At most eight unconfirmed submissions are
held: a ninth different one is not sent, and the person is asked to send one of
them again or reload the conversation first. None is dropped to make room,
since a dropped key would let its submission run a second time. A first
message (no conversation yet) is stricter: it may have created a conversation
the panel has not heard of, and another draft accepted meanwhile would move the
panel into that draft's conversation, where the first message's fingerprint no
longer matches its key and it would run again. While a first message is
unconfirmed, the composer says so and only that identical request is sent,
under its key. **Send first message again** reuses the captured request,
including its attachment references and runtime selections. On acceptance,
fields edited since the original send and new attachments stay in the draft
that moves to the accepted conversation. The pending request lives in the panel
until the server answers or the panel closes.

Retry re-executes only a Run whose execution `failed`. A `succeeded` or
`degraded` Run carried its instruction out, and what it did stays done, so it
is never run again — also when its reply was not delivered and its turn reads
`failed` (`chat_completed` failed, including a finalization completed as
failed after its bounded attempts). `agent.chat.retry` and
`room.message.retry` both refuse such a Run with
`COMPLETED_TURN_NOT_RETRIED` (`turnReadModel.ts`); the web offers Retry only
on a `failed` Run, and on a completed Run whose turn failed it says that the
reply was not delivered and a new message continues the conversation. Only the
newest Run of a direct message offers Retry, and `agent.chat.retry` refuses, under
the conversation lock, a failed Run that a retry already replaced — whether
that retry is running, succeeded or failed in turn. Room Retry redispatches
the original message as a batch. Every current recipient must have execution
status `failed`; replaced Runs and delegated children are excluded. A
`succeeded` or `degraded` sibling blocks the batch with a 409. The web
requires the originating message and all current recipient statuses before
offering Retry.

The Room surface keeps reconnecting through its reads, without a notice for an
interruption. A broken stream leaves what was streamed on screen and marks it
stale: the next read streams a live Run again, and a Run that has settled is
read back even though a turn is held for it. A succeeded Run whose turn still
reads `working` with no reply on the page is not settled as finished; it is
read again with the next polls (at most six) so a finalizer failure can still
show. A 401/403/404 on one Run or its stream removes that Run and its live
turn, including a blocked one, and the Run is not asked for again until an
authorized answer names it (`ShownRuns.restore`, below) or the conversation is opened anew: the messages still name it, but it gets no turn in the
timeline. The refusal is the page's (`ShownRuns`, below): it holds whichever part
of the page was refused, a card or control included, and also where only the turn's
stream was refused and the Run could still be read. A settled Run that can be read while its turn is refused stays —
it still places its Agent and its delegation group — but the turn is not read
again and says that its work is withheld, as a summary-only Run's does;
summary-only Runs are never streamed or read back as turns.

The shared conversation surface labels human messages with the display name
projected by the Room message read, including the viewer's messages and
readable history from earlier Room members.

A 401/403/404 on a read of the conversation's messages is a different thing:
the conversation itself is no longer the viewer's to read. The surface drops
everything it holds of it (messages, queued messages, Runs and turns,
discussions, live deliveries and the cached page), ends its streams, disowns
reads already in flight, stops polling and reports the refusal once through
`onReadError`; its subscription line is not read again either. The Room page
then drops the Room it holds, leaves the conversation and reads the Room again;
only the newest such read reports, so a late refusal of a Room the person has
left never shows on the Room they moved to, nor on another page once they leave
the Rooms page. The Project sidecar immediately clears the Room name, members,
Room list, conversations and selection. It forgets the remembered conversation
and stops polling the old Room before reading the Project's Room again. One
loss of access starts one reload even if several reads report it, and responses
from the prior poll are discarded (`useRoomConversationRefresh` starts over
on each reload). A 5xx on the first reload read leaves the old Room cleared
and its polls stopped. A confirmed refusal of a chosen Room clears that Room
choice and falls back to the mainline. An open navigator reads its Room list
again. A refused mainline is the Project's own refusal: it is
read once, reported, and the chosen Room is kept.
`useRoomConversationRefresh` stops listing a Room it is refused and hands the
refusal to the same handlers. A failed connection or a 5xx is never treated as
a refusal: the sidecar keeps the chosen Room and reports the failure. Settled Runs are not read again on each poll, so a Run withdrawn
after it settled leaves the screen with its conversation or the next reload.

## What each turn reads

A Room turn's reading model is bound to the action that created it, never to a
mode the conversation is switched into, and the server never infers it from
message text. A person chooses once — by addressing an Agent, or when opening
a discussion — and the Manager's own judgment decides whether to delegate.

- **A participant** — an Agent a person addressed, or one a discussion wave
  addressed — reads the **shared window**: on a fresh or reset vendor session
  the standing context, Project state and the conversation title, with no
  transcript (history is read on demand with `conversation.search` /
  `conversation.read`). Search checks Agent text, tool input summaries and tool result
  summaries and shows an excerpt from the first matching field. Both tools accept an ISO date
  or a timestamp with a timezone for time bounds. Date-only bounds cover the UTC
  day, and an explicit timestamp is inclusive. Returned timestamps retain UTC
  microsecond precision and can be passed back as time bounds. On a resumed session only the messages since its own
  last turn, plus the standing context when it changed (`modules/rooms.md`, "Host-bound
  specialists and direct chat"). A recipient serialized behind others also gets the
  replies already given to the same message, each with its `[Changes]` block.
- **A debate** starts independent: in its first round that "replies already
  given" block is withheld, and from the next round every participant is
  handed every answer of the round before to critique. The Manager's closing
  turn is the judge.
- **A delegated specialist** reads the **distilled view**: its standing
  context (when its session does not already hold it), a handoff when its
  session was just renewed, and the Manager's instruction — no conversation
  window. What it changed comes back to the Manager as a `[Changes]` block in
  the delegation result.
- **A summary turn** (the person asked the Agent to summarize the
  conversation) reads only its own request; the session it resumes
  already holds the conversation.

Conversation participation is independent of the Room's available roster and of
one message's recipients. Initialization snapshots the selected participants into
conversation backend bindings; later Room changes cannot enroll old conversations.
The shared execution-context editor adds/removes participants while preserving
existing thread/configuration identity, and the compact entry names participants
and their saved native model. Room Members owns defaults for future initialization.
UI and Assistant settings use the same operation-core commands and current-person
permission checks; see [Rooms](../modules/rooms.md#conversation-participants-and-room-defaults).

## Rendering

`apps/web/src/modules/conversation/` owns shared conversation presentation.
`ConversationSurface` owns the durable transcript, composer and execution
preflight used by both the Room page and Project sidecar; those callers pass
Room audience and roster into it rather than owning another conversation
renderer. Where a Room message goes is decided in the shared Room composer
(`RoomMessageComposer`), so both callers show the same route line; see
`modules/rooms.md`, "Addressing and routing a message".
`ConversationTurn` renders one Agent turn in whichever of its four states it
is in. Shared `MessageResponse` constrains Markdown to its available width and
allows long words, URLs and inline code to wrap, including inside indented
progress text and narrow embedded panels. Wide fenced code and tables keep
their own scrolling; transcript containers must not hide horizontal overflow
to compensate for prose that cannot wrap.
`index.css` scans the installed Streamdown `dist/*.js` with Tailwind's
`@source`, so list indentation and code/table scrolling utilities are generated
from the renderer itself rather than incidentally from other app components.
The Room page uses an explicit `minmax(0, 1fr)` single grid column below `lg`;
an implicit `auto` column lets unbroken navigation labels widen the entire
conversation even when individual Markdown elements fit their bubble.
`pnpm run test:layout` in `apps/web` checks the built Room and Agent Work routes
in Chromium, including clipping ancestors that root `scrollWidth` cannot reveal.
**What a change draws again.** `transcriptView.ts` (`readTranscript`) reads the
messages, Runs, turns and discussions held by `ConversationSurface` into rows of
plain data. It is a pure function that keeps nothing between two readings;
`ConversationTranscript` draws each row in its own memoized component. A
keystroke changes none of those facts, so nothing is read or drawn. A streamed
frame reads the transcript again and draws the one row it changed: React compares
each row with the one it drew last (`sameRow`), field by field. A message, Run,
discussion or streamed turn is compared as the object it is and never looked
through; only what a reading puts together itself (lists of ids, a stretch of a
turn's parts, the saved reply inside its turn) is compared by content. So whoever
holds a fact must replace it when it says something new, and should keep the
object when it does not: `keepMessages` keeps a message whose
`messageFingerprint` is unchanged, `useSameValue` keeps a roster its owner read or
built again, and a Run that is read again simply draws its own row. A field added
to a row needs no registration to be seen; without a rule in `PUT_TOGETHER` a new
array or object only draws too often.

A `DelegationCard` is one such row, drawn again when one of its Agents' Runs, turns
or replies changes. Those Agents' own replies are no rows until the person opens one:
`readTranscript` then gives its process as rows too (`opened`), read whole. A message's
delivery state is carried as the words it shows (`runsDelivery`), not as the Runs behind
it, so a Run that is read again without news leaves the message as it was drawn.

A [clone](../modules/agents.md#own-clones) is named "Agent · clone N" in its reply,
its card, the "delegated by" line, the workspace summary, the pending workspace work, the
controls of a reply that covers several Runs, and the activity strip. A summary names its
batches and diffs once more than one speaker is in it, and a clone is a speaker of its own
although its Run has its Agent's id. N is
its place among the clones the same turn started, by `created_at` and id, over every
loaded Run, so no row can tell it from its own Run. `cloneNumbers` numbers them all in
one pass when a Run is read, never on a streamed frame, and each row carries only its
number: a sibling that is read late draws the rows whose number moved and no other.

Everything a row takes besides its own facts is in `TranscriptFrame`: names,
permissions, commands and the reader's clock. Changing any of it draws every row,
so a withdrawn permission or a replaced command is never left behind in a row that
did not change itself. `useLocalClock` is that clock, the reader's day and time
zone as one value with one timer per page: a memoized surface that writes dates
takes it as an input, or "yesterday" stays wrong at midnight.

`ConversationView`, the frame of the direct chat, the notebook and the source goal,
takes the draft as a prop, so every keystroke draws it again. The messages are its
`children`, rows their owner keeps between keystrokes, each a `ConversationEntryView`:

- The direct chat streams, so its rows follow the Room's rule. `ChatTranscript` gives
  each memoized row its message object, two facts read from the other messages, and one
  `ChatFrame` with the viewer, permissions, retry command and clock. React's default
  comparison decides. `ChatPanel` replaces a message's object when it says something new
  and otherwise keeps it, also for a saved reply whose Run was refused (`readable`).
- The notebook and the source goal keep their row elements with `useMemo` over what was
  read. The source goal's running turn is a row of its own, so a streamed frame draws
  only that one.

A command or a permission a row uses belongs in the frame or in those dependencies.
Do not compare rows with a function that skips a callback, and do not build rows in
the component that holds the draft without keeping them.

Reuse / Dependency Check — the direct chat reuses the Room's row and frame split,
`useLocalClock` and `ConversationEntryView`. It does not reuse `readTranscript` or
`TranscriptRows`, whose rows are the Room's delegation, discussions, reply placement
and message picking, none of which a direct chat has. `React.memo`'s own comparison replaces a render-time
cache of earlier rows, and `messageFingerprint` of the page cache replaces a
general deep comparison. `dequal`, `fast-equals` and `fast-deep-equal` are only
transitive packages here; each would walk whole Run contracts that identity
already answers. No dependency was added.

Room and Project surfaces keep a compact `ConversationActivity` strip
outside the scrolling transcript, above the composer, so later specialist replies
cannot push unfinished work out of view. It names queued, working, cancelling and
blocked Agents using the existing Run/Turn facts; it adds no polling or execution
state. Delegated work is on its card, described under
[Delegated work](#delegated-work). Ordinary participant replies and discussion
replies are not folded merely by author.
`ConversationComposer` is the common input frame used by direct Agent
chat, the Room page, and the Project sidecar; it owns runtime-control layout,
focus treatment, and submission. Room injects its mention-capable editor while
direct chat injects plain text. Both render the selected ACP installation's
generic options through `ConversationAgentSessionConfigs`: one always-visible
**Conversation settings · N** entry counts current participants, including Agents
without editable options. The initial Agents tab shows only participants as compact
name/saved-model disclosures, with one Agent expanded at a time. Model/mode/reasoning
controls have visible labels. Removal and its confirmation sit beside that Agent's
parameters; the hosting Agent explains why it cannot leave. Add Agent from Room
keeps the current roster visible, searches Room candidates and uses explicit Add/Cancel
actions after candidate/CLI selection. A draft edits the initialization selection;
an initialized conversation writes one participant delta immediately. These are not
one atomic settings save. Existing bindings are retained on removal and restored
on rejoin using explicit participant deltas and CAS.
`useConversationSettings` retains unsaved quota consent and save errors outside the
settings dialog. The collapsed Agent and composer entry expose pending state.
Room/sidecar/Agent Work and direct-chat sends open the Agents tab and stop before
submission until model/consent drafts are explicitly saved or discarded. Message
drafts remain intact; no automatic save or resend occurs. A first direct-chat message
still persists its initial options in the existing creation transaction. Settings
drafts remain in memory and reset with conversation/identity/permission lifetime.
The Runtime environment tab leads with server readiness/recovery, Host/Primary,
Files & Code, attachments and isolation/baseline controls. `ConversationEnvironmentSummary`
keeps per-Agent CLI/model/context, handoff/summary links and cache-reset recovery
behind the clearly labelled Agent session diagnostics entry. Missing Git metadata
in managed or non-code folders does not appear as a Git failure; code snapshots
show branch and dirty state without a commit hash. Dirty draft initialization requires
an explicit committed-version or private-snapshot baseline selection. The tab retains
permissions, isolation/baseline and recovery controls. There is no separate Execution
Context card or Project-sidecar runtime editor. Preflight remains mounted while the
dialog is closed so readiness does not depend on opening settings. The dialog has a
bounded viewport height and internal scrolling in full Room, Project sidecar and
Agent Work consumers. A direct chat uses the same entry with its single Agent.
Direct ChatPanel reserves mobile space below its composer for the stacked Shell assistant and
capture launchers, keeping Send reachable. When an unzoomed mobile keyboard
overlaps the layout viewport, the panel fits the visible bottom and limits the
draft to 30% of the visual height. The Personal Assistant phone dialog uses
the same panel sizing. Room uses the existing mobile Shell geometry.
A successful settings write followed by a failed catalog read exposes read-only
refresh recovery rather than another save; sending remains blocked until verified.
Local discard remains available for uncommitted model and quota-consent drafts even
when a Run locks settings, save authority is unavailable, or the catalog has no
configurable options. It performs no server write. Saving blocks discard; a committed
write awaiting readback cannot be discarded, and read recovery remains available
without settings-write authority.
Saved model changes retain their canonical service/operation and explicit pending,
saved and failure feedback; runtime readback updates the compact model summary.
Existing sessions lacking preflight show loading/error with retry, suppress their
unknown count, and never render an editable draft roster. Recovery restores the
server roster and readiness. Successful participant writes consume their revision
even if refresh fails; CAS conflicts require refresh and explicit reselection.
Model readback preserves other Agents' unsaved drafts within the same scope.
Reuse / Dependency Check: reuse the typed settings/participant commands, Radix
Dialog/Tabs and shared Select/Button; keep draft state in the existing React
lifetimes and extend the built-app Chromium fixture. No new dependency, backend
writer or global save transaction.
Creating a draft keeps the settings dialog open.
During execution, authorized users can save per-Agent session options for new
work, including future delegated Runs. Running and queued Runs keep their
frozen selections. Participant and environment mutations remain locked during
dispatch; refresh and new-conversation navigation remain available. Worker/viewer
identities cannot edit. A missing or refused catalog explains why and never inherits
another participant's configuration. Draft messages survive settings and recovery.
Initialized Host/Primary are explicitly immutable; reconnect or start a new
conversation rather than implying cross-Host thread migration. `ConversationView`
supplies the frame and composer, and `ConversationEntryView` the message, used by
direct, notebook and source-goal chat; Room keeps its audience,
reference, routing, and proposal-aware transcript while reusing
`ConversationTurn` and `ConversationComposer`. Proposal cards, status
reconciliation and action-preview filtering have one implementation in
`ActionPreviewCard`; Room and Project sidecar offer inline decisions, while
direct Agent chat links to Proposal review.

The four states are one bubble, not four components. The conversation
projection preserves assistant text and tool calls in protocol order while
keeping reasoning out of the conversation. A tool's card updates in place and
retains completed results. Consecutive read/search calls share a collapsible
group; its header counts the outcomes of the whole group. A failed call can
show as recovered when a later event explicitly reports success for the same
call identity in the same launch, or a later read with recorded
matching input succeeds under a new call ID (see the [ACP event normalizers](../modules/runtime-adapters.md#conversation-events)).
Matching names or errors alone never resolve a failure. A recovered read keeps
its historical result behind the step disclosure. Earlier failures remain in the underlying execution log. Runtime
retry waits that have ended move to Diagnostic logs. Ending a wait does not
establish that any particular tool recovered. Parameters, output and file
changes expand on demand. Parameters and output are text by contract
(`turnParts.ts`), often cut or summarised, so `ToolText` shows them as written in
one plain block: no language is guessed, nothing is tokenized and nothing is kept
once the step closes. File changes use CodeMirror, and code in a reply stays with
Streamdown. Tool disclosure
choices survive updates, whole-process folding and replacement of a live turn
by its saved message. The bounded disclosure store belongs to the conversation
container and stores no message bodies. Technical diagnostics and
native-account observations stay out of the progress stream. Authentication
failures still use the authoritative Run failure or actionable notice:

- **working** — compact tool progress and completed steps, with streamed text
  in order. Exploration failures remain inspectable inside the file group.
- **blocked** — stopped, waiting on the person, said plainly and with somewhere
  to go and act.
- **done** — the reply is prominent; the execution history folds into one line.
  Warning/error notices remain visible independently of that fold.
- **failed** — the same bubble carries the authoritative Run failure and keeps
  its execution history available. A failed tool never independently fails a turn.
  An authoritative cancelled Run carries `run_cancelled` and reads as Stopped,
  while keeping the existing terminal turn state.

Room, sidecar and direct conversation scrolling reuse `use-stick-to-bottom`
through the shared Conversation components. Room, Project sidecar and the Room panel in Agent Work
follow transcript resizes instantly while pinned to the newest message.
Reading above the tail stops following; a return-to-bottom control resumes it. `useConversationScroll` keeps the
paragraph being read where it is through every later change of the transcript's height, above it or below, until the
person scrolls to the end, uses that control or sends. A transcript that becomes shorter never takes them there. The
browser's own scroll anchoring is off in it: Safari has none, and both together would correct twice. Opening process/tool/log
disclosures pauses following so newly expanded content does not move past the
reader.

Reuse / Dependency Check: extend the existing ACP lifecycle, event repository,
Turn/SSE contracts and shared Tool/Collapsible controls. Reuse the installed
CodeMirror comparison and use-stick-to-bottom. Zed's tool/log separation and
OpenHands' incremental tool records informed the interaction; their UI runtimes
do not replace Rainver's React surfaces or Run authority. No dependency added.

Completed action previews attached to older or newer assistant messages are
also hidden from the conversation. They are execution records without a
decision to make; proposed and decided Proposal cards, and failed action cards,
remain accessible through the shared viewer filter used by Room and direct chat.
A settled delegated reply in a Room puts failures without a Proposal inside
its own disclosure.
Nothing about a Run appears under the person's message. Run links are not part
of the shared conversation rendering.

An initialized Conversation restores execution from its persisted
Conversation × Agent binding and Host thread. A Room conversation can select
any ready Project Location available on the selected Profile's Host. The
Profile's workspace can suggest a default for a new Conversation. Editing it
keeps the existing thread's Primary Workspace for preflight, backend selection,
and routing. Current Host
heartbeat, installation and workspace readiness are still checked before a
send. A native copy with no signed-in account remains usable when its ACP
`session/new` probe succeeded. Newly discovered choices and persisted runtime
profiles use the same installation gate; an unavailable ACP session does not
turn a signed-out copy into a selectable runtime.

Editing the already-bound Profile's CLI runtime or installation applies to the
next turn while retaining the Conversation Host and Primary Workspace. Preflight
shows the current selection and readiness without changing thread state; it hides
occupancy/handoff observations from an incompatible old session. Admission and
explicit reinitialization reconcile the change under the Conversation transaction
lock, close the idle old thread and create a fresh Conversation × Agent thread.
The physical execution-workspace reference, files and conversation history remain;
historical Run snapshots and thread references are unchanged. A busy thread/Run
must settle first. The new installation must pass the existing Host ownership,
heartbeat, installation/login/ACP and workspace checks. A changed Profile default
does not select a different Profile, and a runtime edit does not move the Host or
Primary Workspace. Other configuration-only snapshots keep their existing rules.

The draft Runtime environment lists one row per participating Agent. Repeated
entries for the same profile ID appear once. Distinct profiles with the same
runtime and installation stay selectable. The picker shows their saved profile
names and CLI installation, with a default marker where applicable. Model
selection is available in the Agents tab.

The execution context records the Primary Workspace's Git branch, commit,
and readiness as observed at initialization, for display and audit only. No
send compares the current checkout to it: the vendor CLI works in the
directory and reads its Git state itself when it needs to. The Run's immutable
contract records the Git snapshot observed at its start, and the Run's
`output_json.workspace_after` where it left the checkout. Conversation
controls do not switch branches, commit, push, or deploy.

Conversation turns expose shared Run controls: active Runs can be stopped via
the canonical Run API and finish visibly as cancelled with partial output;
terminal Host Runs look up their exact `remote_diff` Artifact, including
managed workspaces. A list that is empty or only failed is asked for a few times
more; a refused one is the Run's refusal, while the file has a gate of its own, so
a refused file is unavailable and only the Run's own read says whether the Run is
refused too (`useRunDiffs`). Another Agent sees that change only as a `[Changes]`
block (files, `+added -removed`, and a `rainver://artifacts/<id>` link it can
read with `input_resource.read`) appended to a delegation result or to the
replies a serialized recipient is given; the patch itself is never inlined
(`modules/rooms.md`). A turn still working is headed by the Agent's name the
way its finished reply is. When one message starts several serialized Runs,
each Agent gets one named turn in the timeline: the first can work while later
recipients say "Waiting for previous Agent" rather than three simultaneous
"Working" labels. Stop, Retry and change controls stay with that Agent's turn
or reply, never duplicated beneath the person's message. The Changes summary and
workspace detail use the same saved integration phase. A finished Agent can
leave a merge waiting for the target; the change stays live until publication
settles and the server posts its result. Stop disappears for a
Run once its turn is settled or its saved reply records a terminal status,
even if the Run list is still catching up. Names come from each Run's
`agent_id` resolved against the roster. A batch whose current recipients
all failed can be retried with an idempotency key using the original persisted
input and execution pin; the retry links new Run ids to
the original user message rather than adding a duplicate message. The prior
failed Agent reply remains as audit evidence but is marked `retry_superseded`
and leaves the shared visible-transcript predicate, so Room history
and later prompt tails do not keep showing or replaying an error the person has
already retried. The dispatching message similarly records
`retry_superseded_run_ids`, replacing its old Run controls with the new ones. Draft
recovery stores only validated text and logical input references in a
destination-scoped, seven-day sessionStorage record.

A Room discussion stays in the one chronological timeline. Messages carrying
its `discussion_id` — plus a notice's own reference and an emergent discussion's
`origin_message_id` — form consecutive **segments** with a thin left rail and
a lightweight topic/round/status label (`modules/conversation/DiscussionGroup.tsx`).
An ordinary interjection breaks the rail; a later segment says "Discussion
continues" where it occurs. No reply moves to a separate transcript or folds
automatically when the discussion ends. The newest segment alone carries
Stop while `active` and extend while `cap_reached` — "Add N rounds" with N the
shape's default cap, or "Open a discussion" for an emergent row. Its header
can also show participants, cost, quota hold and the conclusion excerpt. The
list (`GET …/discussions`) is read with the message poll, and only while a
referenced discussion is unknown, running, or has a message newer than the
record held (a closing reply, a wave after another member added rounds), or was
stopped, extended or continued past its quota here since; a
read never overwrites a newer record from a stop or extend. What has been read is
kept apart from what was asked for (`modules/conversation/conversationDiscussions.ts`):
an answer is taken only when it was asked for after the last command on the discussion
and brings a version no earlier than the record held, whatever was asked for and in
whatever order answers land; one that is behind shows nothing, starts no reads and is
asked for again soon. So a detail that was ended with its round, failed, was behind or
went unanswered for 20 seconds is read again by the next round, also for an ended
discussion, and an ended one that is held is not. The same goes for a discussion only
older loaded messages name, until its detail is held. One stay of a discussion on screen,
from when messages there name it until none does or it is refused, is a *visit*, and so is
the time off it until it is named again. What is
read for those messages belongs to the visit it was asked in and is over with it: the
detail, the Runs that brings, and the discussion's part in a list. A list ends once the
visits of all it was asked for have ended. A list says something only of a discussion that
is on the visit it was on when the list was asked for, and that neither was refused nor had a
command accepted since (`heeds`). So one from before a discussion left starts no read of it
and brings no record of it, whether it lands while the discussion is off the screen or once
it is back, and the composer offers none to join because of it; those that stayed are read
by that list as ever. A discussion off the screen keeps the record it had, may still be
joined, and is told about by the lists asked for since, as is one no message has named yet. The reread of a command on a
discussion goes on. Costs and holds show only beside the record they were read for: while a newer
record waits for its own detail there are none. One round asks for each version once: a
detail that failed, or was read by another round meanwhile, is not asked for again
because a list lands late; a version that list brings is. While a read of that version is still waited for, no
second one is made. A refused discussion is withdrawn with every
read of it that is out, and its waves name no Run any more (below). That refuses no Run
(`ShownRuns`), and all come back if the discussion does. It is opened anew only by a message naming it (its
`discussion_id` or its notice) that is newer than those known when the refused request
was made. The time of its record, another discussion's list, an earlier answer and a
command's own reread do not open it. A refusal of a request from before a command that
was accepted since, or before one answered since, is none.

Which Runs are the conversation's is derived from its accepted window
(`modules/conversation/conversationWindow.ts`), again whenever that changes and never
added up: a Run is while a loaded message names it, a discussion on screen has it in a
wave, or the server has it at work here (`active_run_ids`, or the receipt of a command
until a page asked for after it). From the first of these to the last it has one
*standing*, an `AbortSignal`: while they come and go it is neither read again nor
streamed a second time, and with the last one its reads, stream, turn read and the
reread after a Stop end at once and nothing of them is taken. A command that was
accepted stands either way, without an error and without a reread that nothing would show.
A command is bound to the standing the Run had when it was given (`runTenure`, below), never
looked up again by id: named again since, the Run has another, and reads and shows for itself.
A round reads each of these Runs that is not known to have ended once, whoever names it;
those of an older page are read when it loads, unless something had them read already.
One that the newest page has at work no longer, or whose messages left with a new
window while it was held as unfinished, has its ending read first. Then it stays only
if it did end and the newest message from when it was at work is still on screen: a
failure leaves no message of its own.

Messages are
merged by id, so a message the server revises after sending it — its
discussion stamp, a delegated child listed on it — is picked up in place.
While a discussion is active, the shared Room/Project composer offers
"Current discussion" or "Ordinary message". The former sends the exact
`discussion_id`; the latter omits it. The server stores that choice through
the queue and stamps only an explicitly joined message, so release timing
cannot silently switch its destination. An ordinary message's Agent reply
and controls stay in the main timeline at full available width; pending
serialized recipients say they are waiting, not all "Working" at once.

A `system_notice` carrying `discussion_notice` renders as a
card: `cap_reached` offers the extend action while the discussion is still
held there and something waits to continue (Agents held at the cap, or a
debate's next round) — and a discussion held at its cap can be stopped for
good — `not_admitted` names the Agents and the reason with no action,
and `failed` says the discussion ended because it could not continue. A
`cap_reached` card is titled by the cap its reason names — "Round cap reached",
"Spend cap reached", "Turn budget reached" (`fanout_budget`), "Subscription
limit reached" (`quota_exhausted`) — and shows the notice message's own text,
since its reason is a code; so does a `quota_hold` ("Waiting for the
subscription window"). The header's status names the cap from the
discussion's `stop_reason` the same way. Under the header, the discussion's detail
(`GET …/discussions/:id`, read until it is held and then only when a shown
discussion's record changes — once per wave) adds one cost line per funding source: "Priced models · $x of
$cap", and per CLI login its tokens here and the account's window, marked past
the Space's warning line; while Agent-triggered turns are held at the reserve
line it adds "Waiting for the window (resets HH:MM) · continue anyway". Above
the composer `ConversationQuotaLine` shows any login of the conversation past
the warning line and any held turns with the same "continue anyway"
(`GET …/quota`, `POST …/quota/continue`). An interrupted Run's own
recovery line (`runs/RunQuotaRecoveryControls.tsx`, in the transcript and the
bottom activity bar) tells three states apart: a **waiting** recovery that
continues on its own, a **paused** one that needs a person to decide, and one
**queued behind this conversation's current turn** (`turn_busy`) — the quota is
back, the turn is not free; other conversations on the account never cause it. A waiting line names its next check and, only when
one is known, the expected reset; an estimated one (`resets_estimated`) reads
as unknown. A queued line names no time: nobody knows when that turn ends.
`useConversationQuota` reads that
cache read once the first page of messages is shown, then when a newer message
arrives, when a Run settles (its live reading is
already in the cache), when a shown discussion's record changes, and every
five minutes while the page is visible; a hidden page reads nothing and reads
once on return. Each reading belongs to one lifetime — room and conversation,
viewer and Space, the panel's `ConversationScope` request lifetime and the
browser `sessionEpoch` — and a change starts a new one during render, so the
old line is gone before any effect runs. A read or "continue anyway" answer
from an earlier lifetime never lands, even back on the same conversation
(A → B → A), nor after logout or unmount; within a lifetime the latest request
wins. The provider is never asked from here: the server's
15-minute host sweep refreshes the shared per-login cache. Each warned login
shows when it was read (`checked_at`), and "may be out of date" past 30
minutes (two sweeps). A person may hide an ordinary warning for three hours
(`quotaDismissal.ts`): keyed by the login's `login_key` and window, it shows
again at once when usage rises 5 points above the dismissed reading, crosses
the reserve line or reaches 100%, and lapses when the window resets or another
window or account is read; small fluctuation and ordinary refreshes keep it
hidden. Held turns, their "continue anyway" and an exhausted window are never
hidden. The Usage control also lists the viewer's own API plan sources from
the same read (`plan_sources`), one card per connection with every Agent that
spends it: each connection is read once
on entry through `provider.plan_usage.refresh` in the conversation's Space, a
young reading is reused on re-entry and quick refreshes, readings are kept per
source revision (a new key or restored grant hides the old one and reads
again), another tab's active read is joined (and, if it ran for the
connection's earlier revision, followed by one read of the new revision once it
ends), and late answers after a switch
are dropped ([Provider Policy](../modules/provider-policy.md#api-subscription-plan-quota),
"Conversation plan sources"). The dismissal is display-only — it changes no budget, reserve, hold or
override authority — and lives in `sessionStorage` under a user- and
Space-scoped key (`scopedUserStorageKey`), so it is per person, never shared,
and cleared with the session leftovers at logout (`lib/sessionResidue.ts`). The detail's `waves[].run_ids` is
also the authoritative live index for Runs started by hidden continuation
messages: the client loads and streams those Runs immediately, so later rounds
show which Agent is working before any reply becomes a visible message.
"Continue anyway" is offered only to a Project writer (`viewer_can_write`),
and only on a hold whose login the viewer may spend (`can_continue`); a hold on
someone else's login reads "Waiting for <account>'s window" with no action.
The full Room variant has an "Open a discussion"
dialog beside the composer (topic, participants or "All Agents", shape, round
cap defaulting by shape, optional spend cap), refusing more than
`ROOM_DISCUSSION_MAX_PARTICIPANTS` client-side; its returned message lands as
a send's does. A live turn explicitly listed in `delegated_run_ids` on the
nearest message a person can see (the dispatching message, or for a
continuation the discussion's origin or the container's message), apart from
the recipients' `run_ids`, and never offered a Retry, reads "delegated by
<Agent>" beside its name; the parent Run's Agent is resolved the same way as
the name (the Room's Manager until that Run is read). A recipient Run's
technical `parent_run_id`, used to serialize a fan-out group in one workspace,
does not by itself mean delegation and never produces that label.
A turn's work reads in the order it happened
(`modules/conversation/turnTimeline.ts`). Every visible message divides the work
of the Runs that were active around it: an addition to the same Run, another
request, a card of delegated work. Each part follows the last message sent
before its `started_at`. Between the same two messages every Agent's visible
steps and progress share one order, by `started_at`; only consecutive work of one
Agent is joined. Earlier stretches stay where they happened as their own
rows with the Agent's name; a late tool update changes its step in place. Prose
that continued across a message is cut at that point, except inside a fenced
block or table, which stays whole above. Progress another Agent's step interrupted
continues below that step from the next line. The Run's own card or saved reply
holds the stretch next to it, never work that another Agent's work separates from
it, and alone shows the model, state, stop,
approval, retry and workspace summary. The live stream, the settled turn and a
reload use the same rule, so nothing moves when a reply replaces its card.
Completed stretches fold separately. Exceptions: the saved reply's prose is always
in its bubble, even when more work followed it or another Agent acted meanwhile; a native subagent's tools stay
in its box; parts without a time stay with the card or reply; work older than the
loaded page is shown above its first message until older messages load.
This is presentation only: no message, Run or dispatch changes, and no request
is made per step.

Live-turn cards are anchored by `modules/conversation/roomTimeline.ts`
over the loaded messages; discussion notices, Room reference messages
(`room_display: reference`) and collaboration reminders never anchor a turn. Explicitly delegated child edges form a group; every
member without a reply of its own, including parent and siblings, follows the
latest anchoring message that names a member of its group, or the last message
its own work followed when that is later.
Unrelated recipients and separate delegation groups keep their own positions;
technical serialization parent pointers alone never form a delegation group.
Missing Run relations remain ungrouped until loaded. Persisted message order
is unchanged; each Run's own reply replaces its live row without duplication.
The latest request's current work rows appear at the end of the transcript, so
an older cancellation or reply arriving late cannot appear below them.
Discussion work keeps its placement inside the discussion until a message outside
it separates that work.
A Run that has settled while its live turn is still `working` keeps its row
until the chat finalizer publishes the reply.
The delegated-by label follows Run identity rather than the display anchor.

### Delegated work

The conversation keeps the words of the person and of the Agents they
addressed. Work one turn hands to other Agents is a `DelegationCard` where it
was handed over (`conversation/delegations.ts`): one row per Agent with its
name, state in words, task and one line that says the conclusion, the failure's
reason or what it is doing. The card stays there when the work ends; its rows
then take one line each. Runs handed over together share a card. The same
turn's next hand-over is a card of its own after a message was said in between
or once everything before it had ended, so no card is regrouped later. A page of messages says which Runs it names were
delegated (`delegated_runs`), so their replies stand in the card from the first drawing; the Run read later replaces
that. A preview from the page cache leaves those replies out. The
delegating turn's work is divided at the card as at any message.

A row opens that Agent's whole process (`DelegatedRunPane`): its task, its work
unfolded, its result, what it handed on in turn (as cards), and Stop. There is
no second composer. The pane stands beside the conversation when the surface
itself has the room (320 px for the pane, 420 px for the conversation), with a
divider whose width this browser remembers; otherwise it covers the
conversation with Back. The Room page gives it the Project state column's room
while it is open (`onDelegatedPaneChange`). Closing returns focus to the row.
A replied Run's turn is read when its row is opened, not with the page.

What needs the person stays in the conversation as well as on its card: a
question, an approval or an action they can decide. Integration notices,
discussion turns and Runs that could not be read are not cards; such a reply
keeps the single "Delegated result" disclosure.

An answer a coordinator gives while its Agents still work
([Rooms](../modules/rooms.md#a-message-for-a-coordinator-that-is-waiting)) is an
Agent message without `run_id`, naming its Run as `metadata_json.interim_run_id`.
The turn's work does not repeat that text.

The first message page includes the Room's visible active Run IDs for the whole
conversation. The current-activity companion uses them to discover new Runs
whose delegation or dispatch is anchored to older messages. Such an active
Run (nonterminal or waiting for review, or settled with its live turn still
`working`) that no loaded message names follows the latest loaded anchoring
message in its delegation group, or appears at the end of the transcript when
the group has none; while such a trailing turn exists the empty-conversation
hint is hidden. A Run of a discussion wave started by a hidden trigger, when
nothing else places it, renders after that discussion's last loaded segment;
a discussion with no loaded segment leaves it to the rule above (its group's
anchor, else the transcript end). The client also refreshes
known nonterminal Runs as they finish. The activity bar shows only the latest
request, including its delegations, and at most one status per Agent. It hides
when that request settles. Earlier work remains in the transcript and a new
message alone does not cancel it. Activity controls still target their exact Run.

A message sent while a turn is running is not refused: the composer sends it
with `queue: true` (unless it has attachments), and a 202 shows it at the end
of the transcript as "will be sent when the current turn ends" with Cancel for
its sender; the poll replaces that list with what still waits, and the
message appears in place once the server posts it at the turn boundary
(`modules/rooms.md`). One the server could not post stays there with "could
not be sent" and the reason, and Dismiss for its sender.

Direct Agent chat permits preparing the next message's text and attachments
while the accepted turn runs, but does not submit a second active turn. Its
send indicator ends at the command receipt. The transcript tracks execution separately. The
server's acceptance consumes only the submitted draft: text edited since the
send, subsequently added attachments and uploads still in progress remain.
New drafts continue to persist during the response, including when the first
acceptance binds the draft to its new Session. Completion, quota waiting and
stream failure do not clear that next draft. Restoring validated attachments
does not issue the shared composer's full reset, which would erase them again.
Slow attachment validation restores only fields that have not been edited
meanwhile, and persists the resulting draft without overwriting those edits.
Both surfaces share this through `conversation/useConversationDraft`: the
stored draft and the per-field edit versions it is compared against are
captured once per destination, a new request lifetime only re-validates, and
parent re-renders (such as a freshly derived Folder source list) do not
restart validation.

The Room composer supports additional input for compatible running turns. The
pinned Claude and Codex ACP adapters expose the idle-safe steering contract
described in [runtime adapters](../modules/runtime-adapters.md).

`action_preview` parts are deliberately not rendered. Both surfaces show a
Proposal from the assistant message's own record instead, which is what
survives a reload and what carries live reconciliation against the Proposal's
real status. The same per-viewer projection carries one entry that is no
Proposal: when a status read (`monitoring.status.list`,
`source.gmail.monitoring.status`) in a conversation others read withheld the
asking person's own kinds, its content-free Run evidence (`owner_view`) becomes
a completed preview with that person as `decidable_by_user_id`. Only they see
it (`decidableByViewer`), it is never snapshotted into a shared Room message,
and it renders `OwnMonitoringStatusPanel`, which reads their own status live
from `monitoring.status.mine` when opened, pages on request and reads the shown
pages again after a Gmail monitor is paused, resumed or deleted in it
([System Actions](SYSTEM_ACTIONS.md#monitoring-and-schedule-status)). "Others
read" is what the conversation is, not its headcount: a Room or the mainline
gets the panel even while the person is its only reader, since its history is
shown to whoever joins later.

An owner-only card shown again by a later reply — the same Gmail monitor asked
for again in the same conversation while its card is pending — is projected
under that reply too, from `proposal_card_placements` (owner-only types only,
for their owner alone): the same Proposal and decision, never a second card,
and nothing in the later Run's events or shared message names it
([Sources](../modules/sources.md)).

## Dispatching to a paired machine

A remote Task run is admitted like a server one: one Run, created
synchronously. Task admission writes only the schema version, the Host thread
and the vendor session to resume, if any, in
`model_override_json.host_thread`. The adapter and the installation come from
the Runtime Profile and must match the thread's pins; routing stamps them on
the Run ([Hosts](../modules/hosts.md#installations-own-and-managed-copies-hostsruntimeprobests-daemon-srctoolsts)).
There is no message queue. Do not add one for a remote Task run.

## Failure and pause notices

When a Room Run ends without a reply, the server saves its own text as the Agent's
message: the failure (`Room task failed (<code>): …`, marked
`metadata_json.run_notice = "failed"`) or the pause awaiting a person. That text is
the record and carries the raw error. `runNotice` in
`packages/protocol/src/runNotices.ts` is the one rule that recognizes it, from
server-written metadata and never from prose alone, so a reply quoting the same
words stays a reply, and a failed Run's useful reply is shown as written. Messages
stored before the marker are recognized by their recorded code.

- The Turn reader returns no prose for a notice; the turn's diagnostic or
  `blocked_on` states it. The Project's conversation list returns
  `last_message_notice` (kind and code) with a null preview.
- The web app words it with `conversation/runFailureText.ts` in the reader's
  language. A cause the person can put right (sign-in, quota, model settings, the
  execution computer, access) has its own sentence; any other code gets the general
  one. Only the runtime's own titled notice (`runtime_notice`) keeps its text.
- While a turn goes on, an error a retry may get past is not shown; once it is done,
  it is in the folded work. Publication retries of the server are not shown.
- `handledFailures` (`conversation/roomTimeline.ts`): a delegated Run that failed
  while its parent still has the work, or completed it, is not an alert. Its
  card row says it failed and why, whatever became of the parent.
- A direct chat stores no failure message; its turn states the failure the same way.
  WeChat keeps the text written for its reader.
- A notice cannot be carried into another conversation. The transcript offers no
  selection control on one, and a `messages` reference naming one is refused as a whole
  with `reference_source_unavailable` (`rooms/threadReferences.ts`, the same `runNotice`
  rule plus the Run's recorded code for rows stored without metadata), so a mixed pick
  is never quietly shortened. References attached before this rule keep their copied text.

## Explicit source Space and reusable Run commands

Failed runtime turns use `RuntimeFailureNotice`: localized cause/advice and the
failing phase when known. Raw diagnostic text stays in the server's records. Only
server-classified evidence is used; opaque prose does not establish login or
quota failure. Missing/withheld evidence has no recovery link. A native-login
failure links to the exact Host/runtime/installation in Command Center; a
ModelProvider authentication refusal directs the person to provider settings.
Typed failure evidence refines a generic process exit; specific server outcomes
such as timeout or invalid session retain precedence. Installation positioning
is neutral and does not turn other failures into login advice. A provider-bound
request's Host report never treats native CLI login as provider authentication.
An explicit status refresh reads the authorized Host heartbeat report, displays
its timestamp and does not launch a CLI, authenticate or retry. Changing the
source Space/Run aborts the read and discards late results. Retry remains the
existing explicit, idempotent conversation command.

Command Center's `runtime` and `installation` query parameters locate and focus
the requested copy, alongside its existing permissioned login controls. They
never start login on navigation. A retired copy is reported rather than replaced
by another signed-in copy. Selecting another Host or returning to the list
clears this recovery target. The browser recovery fixture checks the conversation
entry, exact login destination, return and Run-detail entry in both locales,
themes and phone/desktop widths.

`ConversationSurface` and `ConversationExecutionPreflight` accept an optional
`spaceId`. The Room page supplies its Room's Space, the Project sidecar supplies
its route Space, and direct `ChatPanel` binds to `agent.space_id`.
`ConversationScope` carries that source Space and the panel's abort signal through
message paging, discussions/quota, Run reads/turn streams, backend catalogs,
preflight, file/image input, knowledge retrieval and live Proposal decisions.
Room history accepts one older-page request per current window. A replaced
window discards the old page result, including when the latest page is short
or no longer overlaps the previous latest page. Access refusals still apply to the same
session and account lifetime. An overlapping older page keeps the
version already shown. A latest-page refresh preserves a known beginning of
history as long as that oldest message remains loaded. A transient failure leaves history intact
and allows another attempt.
`ConversationLink` resolves logical links in that source Space without changing
URL active Space or the global API context. Existing callers without an explicit
source keep the API's active-Space default.

A `ConversationScope` lifetime is that of one access: the Space, the person and
their role in it (`scopeIdentity`). When the person or the role changes, its signal
aborts with that very render's commit and another begins, and the page's Runs start
empty. The scope itself remounts nothing: what is under it in a work's detail or
progress stays, with its drafts, scroll and open sections. The two conversation panels
are another matter: `ConversationSurface` (Room) and `ChatPanel` (direct chat) key the
scope they open with the person and their role, among others, so either change mounts
the whole panel again. A text being written comes back from its stored draft; what the
panel had read, scrolled to or opened does not. Whatever the panel, a
read, command or reread from before is not sent on, shown or reported, and a new
command is taken at once. A new account handle within a session changes no access.
`useRunActions` and `ConversationActivity` hold their commands to the same identity.
Whatever waits on a scope's signal must let go of its busy state when it aborts, as
the component may live on.

Changing an existing destination remounts the request lifetime and aborts its
reads and streams. A submitted Room or direct message waits for its durable
command receipt independently of that panel. The shared draft hook consumes the
accepted submission before message read-back or stream updates, including after
navigation, and preserves newer edits. A reopened composer waits for a pending
receipt before restoring the same destination's draft. An unconfirmed send is
retained for recovery. A surface that only restored a draft does not save it
again on debounce or close, so it cannot bring back text accepted from another
surface for the same destination. The Room composer stops showing the send as
pending at receipt time and allows drafting while it reads back the transcript.
Source Goal setup resumes a recorded pending message
from an explicit conversation action, leaving the composer for new text. Late message pages and accepted Proposal callbacks cannot
update the previous destination's parent. Binding an uninitialized Room draft to its first Session preserves its typed
text and picked references. Direct chat preserves its live stream
when its own accepted send supplies a new Session id; selecting another Session,
Agent or Space creates a new lifetime. Drafts retain the existing store and destination keys (globally unique Room,
Agent and Session identities), so previously unsent text remains recoverable.

`runs/useRunActions` backs ConversationRunControls for review resume/abandon,
authorization decisions and stop. A blocked turn says what it waits for and is
decided at these controls beside it; there is no separate review page. A direct
chat whose question is outside the loaded history shows them at the reply. Agent Work places pending
background decisions inside the Room/direct transcript via a presentation slot,
so a message-less Run still has an actionable card without squeezing the composer.
Workspace repair cards reuse these controls and suppress duplicates already
presented by the containing workbench. Supervisor holds say retry execution and
retain failure guidance; authorization requests still say approve/reject. Conflict
resolution is a separate explicit instruction on the existing workspace retry,
not permission to skip candidate verification. A command targets one
explicit Run. Authorization approval/rejection uses its owning endpoint and never
also calls resume; Proposal decisions still use the Proposal endpoint and the
existing Room/direct continuation path. Commands reread the canonical Run before
notifying their consumer, never synthesize Task completion. The existing Run
status polling, cancellation polling, Room message refresh and Turn streams remain
the only corresponding update paths; no second sender or execution watcher was
added. Reading a missing execution context does not provision a conversation;
preflight initialization remains an explicit user action.

Workspace integration posts structured `workspace_integration_notice.v1` system
messages into the originating direct/Room conversation when repair is queued and
when integration succeeds, needs no changes or stops. The existing message writer
joins the owning transition transaction; the integration/attempt/outcome key makes
delivery idempotent, and terminal Job replay restores a missing result without
restarting Host work. The notification distinguishes repair completion, candidate
creation, verification status and target publication, with a concrete next step.
Raw instructions, private repair output and Host diagnostics are excluded.

`WorkspaceIntegrationNotice` renders that body at the ordinary system-message
level, with localized copy and source-Space Run links. The recorded structured
details supply the outcome and action targets. Missing or invalid details show
an unavailable state with no action targets. Direct chat reuses
`usePeriodicRefresh` for visible, idle Session reads and appends only new
integration system messages, preserving streaming replies and message IDs.

RoomMessageComposer and ConversationInputComposer both pass the source scope to
session file search and Folder tree/location/snapshot reads. Before a Session exists,
both pickers filter files on the current directory page. Opening a directory requests
its direct children, and the next page uses the returned `next_offset`. Going back
restores the previous directory and offset. Closing or switching the picker invalidates
pending listings. A pending snapshot
from the picker or a Room @file selection blocks button, keyboard and direct-chat form submissions through
the shared composer guard until the read and digest settle. Resetting the draft
invalidates the pending selection and its late success or failure. Search cancellation
and panel cancellation combine through `lib/mergeAbortSignals.ts`, which uses
AbortController listeners rather than AbortSignal.any. Direct chat consumes its
self-accepted Session once; an external selection starts a new request lifetime,
including when returning to that earlier Session.

Settled/finished Room streams and completed Run commands abort their own request
controller, releasing composed listeners without aborting the panel lifetime.
ChatPanel keeps the requested and self-accepted Session in one state transition;
StrictMode replay preserves a self-accepted stream while external selection still
replaces its lifetime.

Agent Work (`modules/agent_work/`) embeds these same Room and direct surfaces.
Every mount of either surface, on any page, reports the message ids it rendered,
with a fingerprint of each shown body so a reply updated in place is reported
again, through `useAttentionViewing` to the Shell's attention provider, which records
the personal reads server-side; the optional onMessagesDisplayed callback
additionally tells Agent Work what this open showed, and initial read failures
call onReadError instead. These are display evidence for personal reading
decisions, not another fetch or send path. The same surfaces, and the shared
`useRunActions`, also tell that provider about a send, decision or stop while it is
in flight and what the server confirmed (the Runs a send started, the Run's reread
status), so Agent Work's list rows can show it on the exact source Space row; this
is presentation only. A Room send's acceptance receipt (`onAccepted`, with the
Runs it names) confirms the hint and starts watching those Runs before the message
is read back, and a reread that then fails is reported as such (sent, reloading)
rather than as a failed send; the accepted draft and key were already consumed,
so retrying never sends it twice (see
[Agent Attention](../modules/agent-attention.md#left-column-views-and-the-conversation-directory)). Room Surface's
readOnly mode keeps its authorized transcript and existing update mechanisms,
hides the composer and omits Proposal/discussion mutation callbacks. Nested
ConversationScope lifetimes preserve the workbench's action user/membership hints;
ConversationRunControls uses them to hide ineligible commands while owning APIs
remain authoritative. Existing page callers keep their prior defaults.

Room retry callbacks are omitted only for an explicitly `readOnly` surface or a
delegated Run, independently of Run owner/instructor standing. Existing Room page
and sidecar callers do not acquire a new `viewer_can_write` gate. Agent Work
chooses `readOnly={!room.viewer_can_write}` for its own embedded transcript, so
its reader mode still has no retry. The server retry service requires a visible
Room, conversation and Run with its original visible user input; the boolean in
`requireRoom(..., true)` requests a row lock, not write authorization. Workbench
Run controls share protocol approval ceilings with server policy, explain insufficient
or missing risk authority, and reserve standing reasons for active Runs. All
command eligibility remains advisory to the server's owning authorizer.

`ConversationSurface` and direct `ChatPanel` report displayed message ids with
their source Space/Session through optional `useAttentionViewing`. The Shell
provider records personal reads through the existing view endpoint; an open
conversation does not suppress new-revision alerts, and opening one marks nothing read
before the server has confirmed what was displayed. It is inert outside
AgentAttentionProvider, and on a surface kept mounted out of sight. What counts as a
view, and how a failed report is made up for, is under
[Reading a conversation](../modules/agent-attention.md#reading-a-conversation).

Sent-message attachments use separate image and file rows in
`ConversationInputPartsView`: image thumbnails wrap together; file references
and immutable current-file resources each occupy a compact row below the
images, without stretching to thumbnail height.


Execution preflight surfaces each Agent's estimated prompt-cache expiry outside
its collapsed details. It uses the runtime-declared TTL and last completed Run,
without a token-count threshold or a universal one-hour assumption; unknown TTLs
do not claim expiry. The existing visible-page 30s refresh advances the notice.
The explicit, confirmed fresh-native-session action passes the current
Conversation id to `/rooms/:roomId/agents/:agentId/reset-context` as `session_id`.
It clears that Agent's native continuity and handoff, not chat history or other
Agents/Conversations. The server retains Project writer/Room member/host-owner
and dispatch-lock checks. Omitting `session_id` preserves the older roster
latest-Conversation action. Reset threads report no last-Run timestamp for cache
expiry until the new native session runs again.

Cache expiry notices are aggregated into one collapsed count summary. The
explicit Agent-specific reset choices are revealed on expansion in a bounded
scroll area. No notice wrapper is mounted when no runtime is expired, keeping
the configured execution row at its compact height.

A selected active Room conversation offers **Copy link for Notes** and
**Citing notes**. The citation uses the Project Rooms destination for that
conversation. The backlink read requires the current Room and conversation
audience as well as access to the citing Note. See the [Notes module
guide](../modules/knowledge-base.md).

## File links and temporary previews

Assistant replies with a known producing Run resolve local file references as
preview actions rather than browser paths. Relative paths (including `.agent/`)
and legacy `/home/...`, `/tmp/...` references never navigate to the app catch-all.
The Markdown renderer classifies local links and images after HTML sanitizing
and before URL hardening, preserving relative paths verbatim for the Run API
instead of blocking bare filenames or resolving them as browser URLs.
Files outside a readable, registered primary workspace fail explicitly; an
arbitrary local pathname is not read authority. Older replies without a Run
explain that the preview is unavailable instead of opening the homepage.

`GET /api/v1/runs/{runId}/file-preview?path=...` checks current source-Space,
Run-body authority and, for published outputs, artifact-body authority. A
workspace reference is checked with the normal Project Folder reader (Project
ACL, pinned active Location, Host ownership/liveness and PathPolicy, no
symlinks); text opens Files & Code at `?folder=...&path=...&line=...`.
Workspace raster images open in the same preview dialog. Workspace migration
fails explicitly rather than silently opening another checkout.
Workspace text navigates directly once authorized. A Run output opens its
dialog during the read and shows a loading state. The file title stays above
the preview body while a long text file scrolls within the dialog.
Image previews open fitted to the viewport. The mouse wheel zooms around the
pointer, and dragging a zoomed image pans within its bounds. In the focused
preview, plus and minus zoom, the arrow keys pan, and zero restores the fitted
view.

For a temporary image or text preview, the Agent copies the file into its
Run's `RAINVER_OUTPUT_DIR` and uses
`/__run_output__/preview.png` as the link target, or the same target in image Markdown. The daemon
collects it on exit, using the existing Run output upload and artifact
retention/ACL. No manual Task declaration, report manager or download step is
required. These previews remain with Run history under existing storage
lifecycle; they are not a new permanent Knowledge object or an arbitrary host
file server. Previously unpublished `/tmp` files must be provided again. Output references are scoped to the
message's producing Run, not a global alias. When sharing an earlier result in
a new reply, re-copy still-authorized files into the current output directory;
verify existence and collection limits before linking, without claiming an
upload acknowledgement before collection. HTML is inert source text, not a
rendered report or a gallery: use direct raster links for visual comparisons.
Prompt guidance lives in the generated Work Skill, not repository AGENTS files;
path/Run/artifact authorization remains enforced by the preview API.
The preview finds a name by the Host upload's own record of it, so a file the
Run also declared as a Task output (which retypes the artifact) stays
previewable. A name with no file answers `output_unavailable` with a reason
from what the upload carried (`output_json.output_delivery`): `pending` (the
current attempt has not uploaded yet; the dialog offers a retry), `rejected`
(uploaded but refused by type, size or name), `not_delivered` (the upload did
not include it) or `not_received` (the Run ended and no upload arrived; the
Host keeps a recovery copy of a failed upload).
Links in the current turn are decided before any click. Each Host event
records the launch writing it (`host_thread_events.launch_id`), and a text
part carries that launch as an opaque `output_ref` (a digest, never the launch
nonce): a parked Run resumes under a new launch, and its `/__run_output__/`
names refer to that launch's files, not to a same-named file an earlier launch
delivered. `RunTurn.outputs` lists, per referenced launch, `pending` (the
Run's current launch has not uploaded), `delivered` with the names this reader
may open (the artifact detail-read gate, without recording a read), or
`unavailable`; the stream sends it on `turn.state_changed` whenever it changes.
Only a delivered, readable name is a button, and the preview request names its
`output_ref` so only that launch's file is read. Otherwise the link's words stay
in the reply with a short inline reason (`not uploaded yet` / `not available`).
Saved replies keep the producing launch in their message metadata, so opening
one before the turn loads and replacing streamed text with the stored reply
both keep the same file scope. A historical reply without a reference can
resolve on click only if one launch is recorded and there is no recorded
restart. When the scope is ambiguous, the preview asks the user to have the
file shared again. A supervisor hold over an already ended attempt shows
undelivered files as missing.

The browser reads only on click, in the source conversation's Space, and opens
a closable Dialog without changing the current route. PNG/JPEG/GIF/WebP bytes
are checked before a local object URL is created; SVG/HTML are never active
image previews. Text previews are inert text. Closing, unmounting or opening
another preview aborts/discards older responses and revokes image object URLs.
Other external links retain Streamdown's confirmation policy and external
images retain their existing no-automatic-fetch policy.

Reuse / Dependency Check: reuse Run outputs and artifact ACL/provenance,
`@rainver/folder-read` bounded no-symlink reads, Files & Code tabs, Streamdown's
post-sanitize extension points, and the existing Radix Dialog. Native raster
image display needs no added dependency or second file storage service.


## Sources goal consumer

SourceGoalPage reuses ConversationScope, ConversationView, useConversationDraft,
existing Run turn streams and action preview cards. SourceGoalConversation stores
canonical Session/user messages and attaches existing headless source_goal Runs
through chat_turn metadata; the existing chat finalizer writes assistant replies.
This consumer accepts text only and hides unsupported attachment/Retrieval
controls. Normal Conversation/Room consumers retain their existing controls.
Draft goal text never mutates the approved active plan or its repair semantics.

Source goal user messages carry an audited adjustment cycle and dispatch state.
Only a new authenticated user message opens a finite cycle; canonical Run/Profile
admission remains authoritative. Dispatch failures release pending claims, and
message-key retries reuse a committed Run. The shared draft hook accepts an
optional persistence predicate; only the goal composer opts into recognized-secret
filtering and clearing old forbidden drafts. Its adjustment dialog also opts
into `flushOnUnmount`: the hook flushes through the same persistence predicate
when the dialog closes before its 250ms debounce, only after restore is ready
and while the destination and session epoch still match. Logout cannot
recreate a cleared draft. Other consumers keep the default debounce behavior.

`ConversationComposer.inputAttachmentsEnabled` defaults to true, including legacy
consumers without a parts callback (for example Notebook). Only the goal surface
explicitly sets false. Missing callbacks are not a signal to alter consumer UI.
Goal dispatch stores stable typed/code categories and emits the existing error
envelope; frontend code mapping precedes legacy detail-message fallback.

Source goal setup reuses the existing default assistant (normally OpenCode) or
explicitly selected Agent/Profile and model/mode picker. Agent-assisted search and
approved API sources are explicit paths; neither replaces the other silently.
Agent results are labelled Agent-provided and not independently verified. Search
capability, supplier usage and cost may be unknown; existing execution/fee gates
apply. Canonical Run progress survives leaving Reading. The sole result-submission
action, rather than conversation text or a tool name, records a collection sample.
Missing API credentials are questions with the existing secure settings route,
never requests to paste keys into chat. See [SOURCE_GOALS](SOURCE_GOALS.md).


### Project checkout isolation

New Project-Location chat contracts freeze `execution_workspace_version: 1`.
`projectFolders/executionWorkspaces.ts` allocates a durable Conversation owner
and Run binding before Host launch. The Host must advertise execution-workspace capability version 2; failure
holds the isolated launch and never falls back to writing the original checkout.
The launch frame carries the identity and generation, and verification and
Run output preserve that identity. Legacy vendor sessions resume only when their
stored workspace binding matches. Runtime profile caches are partitioned by the
workspace identity, including generation.

`workspace.change.complete` uses the shared Operation Core. It is an explicit,
revision-checked completion intent, not an immediate Git write. A durable Job
waits for process exit and checkpoint before preparing integration. Partial,
failed or yielded work remains checkpointed without implicit publication. A
yield freezes the parent's actual files before delegated work can be admitted.

Publication is not conversation ownership. A ready/integrating batch, including a
paused background repair, cannot hold the next human turn after the prior chat
reply completes. A new turn gets its own change set without changing the older
integration's frozen base/source. A repair Run is a separately tracked background
execution, not a nested conversation or a new recipient for human messages.

New conversation drafts default to `snapshot` (include current changes) for dirty
source folders. The person can select `committed` instead before confirming the
execution context; changing Host or Primary resets the draft to `snapshot`.
Existing initialized conversations awaiting a baseline still require an explicit
choice, including for active attachments. It uses the existing initialize command;
no caller predicts whether a future prompt writes. Every writable mount receives
its own private workspace. Same-repository aliases use one canonical authorized
root; a subdirectory requires the repository root in this Run's frozen grants.
Conflicting permissions on overlapping aliases are rejected. Host `workspace_scope`
performs physical resolution; the server receives Location ids and relative
subpaths, never remote absolute paths.

Workspace batch rows (`runs/WorkspaceChangeList.tsx`) are shared by the Outputs
drawer (`WorkspaceChangesCard`, every batch bound to that Run), the conversation's turn
summary, its pending-work entry and Files & Code › Agent workspaces. They
separate saved private work, integration and cleanup, and expose explicit
complete/retry/keep-without-merging through the three Operation Core commands.
Change rows, repair controls and failure guidance share one visual level; they
are not rendered as framed cards inside one another. Base commits, refs, recovery
ref counts and Host capacity sit in a collapsed technical-details disclosure.

A Room conversation groups its loaded timeline by request (`roomTurnGroups` in
`roomTimeline.ts`): the Runs one message started plus their explicitly delegated
children. A child is explicit when a loaded message lists it in
`delegated_run_ids` or its Run record carries the server's `delegation_id`; the
second keeps a child reply and the parent's final reply in one group when the
announcing message is on an earlier page. `parent_run_id` alone also marks
serial queueing and never forms a group or folds a reply. Once every Run in a group is settled, one
default-collapsed `TurnWorkspaceSummary` line sits under the main Agent's final
reply (under the group's last message, or its last card, if it wrote none). It reads each Run's
bound batches, lists each batch once and leaves a batch several turns share to
the latest *settled* group that touches it (`planTurnSummaries`); earlier
groups keep their exact per-Run diffs, and a later group that is still running
or waiting for approval does not take a batch from them.
The mounted Room conversation subscribes to the existing Project update
stream in its source Space. A notification rereads pending work and summaries
with unfinished changes, even if their Runs already ended. It refreshes the
transcript in place and checks older loaded failure notices by message ID
through the same Room read. A confirmed obsolete notice leaves the timeline
without dropping older messages or requiring the person to reopen it.
An eligible saved batch shows its merge action using the Run's existing
workspace facts while the summary refreshes them. The diff is checked
separately in the expanded section. A single eligible failed merge also exposes
its target action next to the collapsed turn or complete pending-work list.
The pending reader applies a slow first page before one queued refresh for
the same conversation and permission scope. Changing scope invalidates it.
While what it shows is merging or being checked it also reads every 3 seconds, on
the shared periodic refresh, which decides by what is shown and so goes on hearing
a return to the tab while a read is out. The return ends a periodic read left
unanswered and makes one in its place; a read made for a change is neither ended
nor doubled. An answer ends the reads asked for before it. A read made for a change
and a continuation have 20 seconds, a periodic read the six intervals of its round;
one that ran out of them has failed, and a failure is shown at once with "Refresh",
also while a retry is out, until the next answer. "Refresh" ends what still hangs and
asks anew. A read ended by a return, or one whose time passed behind a hidden tab, is
not a failure. A refusal (401, 403 or 404, of the first page or a continuation) ends
everything asked for or owed before it and withdraws the list; only a read asked for
later, for the next change, shows it again. A refusal that a later read overtook
with an answer has no say.
Neither the collapsed nor the expanded merge action is offered while another Run is using the
batch. This includes any Run of the summary that is still working and a
later turn's Run the conversation still sees as active or waiting for review
(`useBusyChangeSets`). It also includes a batch whose server `merge_blocker`
reports that any bound Run is active, waiting for review or still owes its
checkpoint. The summary reads the batch again when such a later Run starts or
settles, and keeps polling while `merge_blocker` is set.
The conversation, not a summary, records each release (`useMergeHolds`, keyed by
batch): the number of the newest workspace read started anywhere on the page
when the batch left the busy set. Whichever summary shows a released batch, the
one that held it or one `planTurnSummaries` hands it to as the later turn
settles, holds its merge until that summary's own read of the batch's Run,
started after that number, succeeds and reports no `merge_blocker`. Facts a
summary mounted with (the Run record's snapshot), already had, or was still
reading do not count; neither do a failed read or a remaining blocker. A batch
that becomes busy again is released again with a newer number. Holds live as long
as the conversation surface: a Space, Room, conversation, viewer or permission
change mounts a new surface with none, and reads of the old one are abandoned.
A batch that was never busy still offers its merge at once.
Every workspace read is abandoned after 20 seconds and reported as a failed read
(with the summary's Refresh). Ordinary pending work is polled every 3 seconds for
at most 120 reads per batch, counted from when that batch became ordinary
pending work: a batch entering it is not cut short by reads another batch used
up, and one that stays ordinary pending work, while other reading continues,
keeps the count it has. A mounted summary keeps reading a released batch it still
waits to confirm without that limit: quickly at first, then backing off until
reads start at most 30 seconds apart, until it is confirmed or the summary
unmounts. That interval runs from when the previous read started, so a read that
timed out after 20 seconds is followed by the next one 10 seconds later, not 30.
Each read decides what follows from its own result, with the summary's
confirmation rule, not from what the summary last rendered: a batch it confirms
that the server still reports changing (for example `integrating`) becomes
ordinary pending work, with its own 120 reads counted from then. Each batch is confirmed on its own. Refresh restarts both with an
immediate read. The server's background-merge admission
still makes the final decision.
The line names the most urgent state — needs a decision, merging, not saved,
saved privately, kept, merged into the target, adopted by the parent — from
server facts: `landing` is `target` for an integrated root batch, `parent` only
when an adopting parent batch records the child in `adopted_child_change_ids`,
and `parent_unverified` otherwise; a parent Run's success is never read as
adoption. A read-only turn with no batch and no recorded diff shows nothing; a
failed workspace read or a missing diff upload is shown as unavailable, never as
no changes. Approval, stop, resume, retry and quota controls stay with their Run
and are never folded into this summary. A separate collapsed pending-work line at the end of the transcript, after
current Run content, lists unfinished batches of the conversation that no mounted summary is
displaying (older pages, failed turns, retained generations, unadopted
children). Failed native merges and in-progress native integrations of the
conversation itself stay at the end while listed there. Loaded turns leave
those batches to the pending line, even if an older reply finishes loading
later. A busy batch remains held until a post-release session read. When a
batch leaves the session list, a turn taking it back confirms its current
state under the same release rule before offering another merge.
Each summary reports the batches it actually shows. If it has no
batch facts to display or is not rendered, the batch stays in the pending
line. The line pages with the server cursor and
continues past a page that is entirely shown above. Direct-chat Run
controls show the same summary for their single Run.
When asked to fix integration conflicts, an authorized Agent can send
`repair_instruction` through the existing workspace retry. This starts a bounded
candidate-editing Run using its current runtime and lineage. It does not move
the chat's working directory, create a nested conversation or require a human
to invent a content decision; ambiguous intent can still request clarification.
Multiple repositories integrate independently and show partial success. Run file
preview reads the binding's immutable checkpoint on the owning Host, including
after physical cleanup. Pending checkpoint returns 409; no live-source fallback.


An initialized Conversation retains its pinned stale Location after a Project
Location switch; an existing Run binding or active attachment grant also remains
a valid pin. A new unpinned selection must use an active Location. Quarantined or
retired workspace generations cannot be reopened by retrying a bound Run or by a
late launch report. Integration uses the frozen launch layout and the published
repository's own verification recipe. Missing layout or checks blocks publication;
full Run content visibility and current publication authority are required.


Workspace preflight maps both waiting_for_baseline and
execution_workspace_host_upgrade_required to workspace_ui.execution translations
in its initialized entry and expanded summary. The workspace result card explains
a blocked checkpoint, disables Finish changes, and exposes evidence retention even
when no source commit exists. A failed checkpoint is never presented as saved;
withdrawal preserves the old binding and uses a fresh generation for future work.

### Workspace integration and the final reply

An Agent's explicit completion/retry intent is fulfilled inside its current Run
before its final answer. The adapter holds source/repair answer drafts and
terminal status; activity remains on that Run's ordinary flat event stream.
When a new tool call or plan follows buffered prose, the adapter releases that
prose as progress before the new work, while execution is still running. Only
the trailing candidate reply waits for final validation; late tool output and
status updates do not release it.
Output validation/materialization precede integration; project checks run on the
exact candidate. The Run retains its turn until repair, verification and target
CAS complete, then gives the actual final outcome. A native runtime may be
re-entered for another candidate phase in the same Run, not a hidden successor.
A stopped or blocked task reports its concrete blocker and does not later start
another Agent Run. Legacy background records remain accessible as history.

### Completed ACP reply boundaries

ACP assistant chunks are joined within their message identity. A new message,
or anonymous prose after a tool call, replaces the candidate final reply; progress
still streams separately. On reload the persisted assistant reply is authoritative:
buffered earlier prose remains work history and only the last reply stays visible
when work is folded. Usage and other metadata notifications do not split prose.

Conversation settings offers one **Automatically continue after quota resets**
checkbox for the current conversation. It is off by default and saves on change.
People with settings-write access can change it during an active Run.
It applies to the saving person's future quota interruptions across that
conversation's Agents, even after reload. The existing settings command updates
only this preference, preserving runtime choices. Turning it off before
admission pauses successors relying on it.

The saved per-Agent conversation controls also offer advance consent to switch
models after native CLI quota exhaustion. This is off by default, saved with the
existing settings command, and stored separately from ACP selections in session
metadata. It applies only to the saving person, Agent, runtime profile and runtime
key; ordinary options and other members' preferences are preserved. Recovery
uses the existing same-installation model alternative and Supervisor budget;
revoking the setting pauses a settings-authorized successor before admission.

## Choosing the CLI account

The Usage button is the one entry for accounts: its ring, percentage and, where
there is more than one account, the name of the account in use belong to the
same login. Its panel (`ConversationUsage`, with `ConversationAccounts` for the
cards; bottom dialog on a phone) shows one card per Agent: the account in use
with every window, each other account with its fullest window per allowance, and
the choice itself on the same rows. A login shown on a card is not listed again
below; API plans and logins the viewer may not spend keep their usage-only rows.
Choosing an account saves at once. Automatic choice is saved only after the
ticked accounts are confirmed, by a button that stays in view. The card also
holds the idle summary and **Compact now**. Problems and refusals arrive as
codes (`ConversationAccountProblem`, `CONVERSATION_ACCOUNT_REFUSALS`) and are
worded by the client's translations. Rules:
[Conversation accounts](../modules/rooms.md#conversation-accounts).

## Compact account usage

The Room composer has a permanent compact ring and optional percentage independent
of dismissed quota warnings; Usage is retained only as its accessible name and
panel heading. Its ring reports the fullest known shared account window among
the selected recipients. For a login with only independent native allowances it
names one native window explicitly in the tooltip/accessibility label, never an
account total or an inferred current-model allowance. Unknown is a dash, never zero. The desktop popover/mobile
bottom dialog groups connection copies by a server-derived opaque account pool scoped to this Space and conversation,
unions Agent ids and chooses the freshest reading per window without summing
percentages. All account cards form one continuous list, with selected recipients
first and no Other accounts heading, in the same height-bounded internal scroller.
Each window keeps its own reading clock and reset. The composer and expanded
readings compare utilization on the outer ring with elapsed time as a solid
inner sector for a known fixed period or a Cursor cycle with measured boundaries.
The tooltip and expanded readings include time left when the reset instant
is known. The shared Usage clock updates locally each minute and on resume.
Expired percentages are labeled as previous in details and excluded from the
button and warning summaries. At the first visible clock update at least 75 s
after a reset, both surfaces reread the server cache once. The Host scheduler
owns the Claude reset probe. No browser timer issues vendor commands.
Display-only `display_windows` reuses
`hosts/subscriptionUsage.quotaWindows`, preserving stable vendor ids, labels,
nullable readings and per-window clocks. Absent windows are omitted, measured
zero remains visible. Antigravity `gemini-*` native buckets appear first;
`3p-*` shared third-party buckets are folded together (not duplicated per model),
and unclassified scoped buckets remain under Other allowances. Folded allowance
groups expose a warning summary when any allowance reaches the
Space warning line. No model routing is guessed from a label, and no independent
allowance is added to or averaged with another. The admission `window/windows`
contract and 15-minute probe schedule remain unchanged. ModelProvider-bound latest threads are excluded
from subscription accounts. This is account capacity, not conversation cost;
reliable per-conversation cost is not inferred from account percentages.
Manual refresh reuses the canonical Host usage command with source Space and
existing remote Host-owner / built-in Host instance-admin authority; cached GET never probes. The 15-minute background
scan and snoozable warning remain unchanged. Number visibility uses user/Space
session storage and existing logout cleanup. No new library, DB table or quota
collector is introduced: Radix Popover/Dialog and shared Button own interaction.

Participation editing uses explicit deltas plus the preflight participation revision;
complete snapshots also require that revision for initialized conversations.
Runtime-only requests do not enroll or remove Agents. Summary participant ids
represent shared roster state while runtime/profile details remain viewer scoped.
Command runtime choices explicitly project only Agent, profile, runtime key and
installation; pinned read projections carry extra state and must not be forwarded
to strict inputs. Missing manager runtime information gives reload/settings guidance.
Local draft participant overrides reset when the Conversation, Room or permission
scope changes; pending callbacks from the old scope cannot update the new one.
This clears only unsaved selection, never the initialized shared participant list.
Draft mention/discussion candidates follow the explicit initialization selection
in Rooms, the Project panel and Agent Work; before selection is available they use
the uninitialized roster semantics. The singular runtime resolves the active manager; models saved in the composer
refresh scoped execution summaries immediately. Room defaults are per-Agent
patches with CAS on the existing Room roster revision, preserving omitted entries.
For a new conversation, an explicit Room runtime and its options take precedence
over the matching Project Agent default. An unset Room runtime inherits the
Project Agent setting where eligible. The session binding stores the result at
initialization, so later changes at either scope affect only new conversations.
Delegated and continuation Runs cannot use the three settings write operations,
even when their effective root origin is manual. See [Rooms](../modules/rooms.md#conversation-participants-and-room-defaults).

### Conversation settings interaction

The shared settings dialog keeps one model Select mounted in every Agent row.
A separate button discloses other parameters; a single participant opens with
all parameters visible. Room membership edits remain immediate revisioned deltas,
and the manager uses a badge instead of a disabled removal action.

For an existing session, selecting a model immediately uses the canonical settings
command and catalog readback. The submitted configuration combines the saved
baseline with only the model selection. Other parameter and quota consent drafts
are preserved, require explicit Save, and are restored after model readback.
A synchronous per-Agent guard prevents overlapping saves; controls show saving
until readback completes. Send remains guarded with its message intact on a
pending or failed change. A committed write with failed readback retries only
the catalog read. Local failed choices may be discarded even during a running
turn, but committed read obligations cannot be discarded. Scope changes invalidate
callbacks. Direct chat before session creation edits the first-message selections
without issuing a save or claiming persistence. Acceptance advances those submitted
choices to the session baseline, including embedded chats without URL navigation.
Dirty comparison uses selection id/type/value rather than array order or metadata;
reverting a choice clears dirty state without hiding real parameter or consent edits.
In-place model menus fit their clipping ancestors and scroll their own options.
Select captions use a non-label wrapper so pointer selection cannot reactivate
the trigger through native label activation before first send.
Expired catalog reloads reject instead of reporting a successful refresh.

Runtime environment presents readiness, device connectivity, a read-only working
folder, workspace mode and existing directory grants. Empty attachment state shows
only Add folder; permission consequences appear beside actual grant operations.
Fixed-environment rationale accompanies New conversation with another environment.
Diagnostics and session recovery remain in one disclosure. Dirty-workspace baseline
selection and its server gate remain mandatory.

Agent settings keep the name, compact model selector, short removal action and
parameter disclosure on one row. The model selector sizes to its selected name instead of a fixed truncated width.
The model label remains available to assistive
technology; expanding adds only other parameters below that same row.

The compact model trigger uses the shared Select ghost variant and opt-in Radix
Popover overlay, escaping dialog scroll containers without growing their scroll
height. Host/主持 occupies the existing Remove action width and explains the
hosting participant requirement without offering a removal action.
Reuse / Dependency Check: reuse the installed Radix Popover and existing shared
wrapper for collision/dismissal/focus layers; no new dependency or positioning
engine. Other Select consumers keep their existing rendering.

Agent row disclosure uses a full-width keyboard-accessible button behind the
name and empty space, retaining its chevron and expanded state. Model text
triggers omit their own chevron; model menus and participant actions remain
independent siblings, so their clicks do not toggle the parameter disclosure.

Composer Agent/File/Skill autocomplete uses ComposerSuggestions with the shared
Radix Popover layer outside transcript clipping. It anchors to the editor, keeps
typing focus, contains menu scrolling and preserves keyboard/click insertion.
When a shorter Room suggestion list takes the selected index out of range,
the first option becomes selected for highlighting, accessibility and keyboard insertion.
Reuse / Dependency Check: reuse the installed Radix Popover and shared dialog
container support; no new positioning engine or dependency.

### Mobile Project conversation frame

`conversation/mobile/` owns only the compact navigation drawer and viewport
subscription. Room and Project sidecar keep their existing ConversationSurface,
execution preflight, Room permissions, draft scope and file-resource validation.
The drawer searches only the current Room's conversations and shows their shared
[Conversation status](../modules/agent-attention.md#conversation-status). The Room drawer holds the full conversation title,
audience explanation and Notes actions below navigation. On small screens a
working or queued Room turn without output, model or delegation metadata can
share a line with its name and Stop action. No second transcript, transport or backend writer is
introduced. See [Frontend Layout](../modules/frontend-layout.md) for Shell,
safe-area and visual-viewport ownership.

Narrow installed iPhone PWAs share `core/useIPhonePwaViewport` geometry with the
normal-page Shell: `100vh` normal flow at rest (the device-verified C probe),
unzoomed visual height for keyboard-sized overlap, then C after dismissal. This
keeps Room/sidecar/drawer sizing from restoring the shorter resting API height.
Narrow conversation composers keep a stable 16px CSS font for the focus zoom
guard and scale the editor, placeholder and reference backdrop together to the
app's 14px visual size. The editor width compensates for the scale. Both focus
states use the same geometry, and the page still allows user zoom.

The Room drawer focuses its dialog container on open, preserving the Radix focus
trap and close-focus restoration without automatically activating search/keyboard.
Coarse-pointer input font protection also applies outside PWA detection and to
portals. Drawer height consumes the keyboard-adjusted bottom safe inset; the
shared modal backdrop explicitly covers C's height in installed iOS mode.

Reuse / Dependency Check: reuse installed Radix Dialog and shared Button/Input,
existing Room selection and Reader's unzoomed VisualViewport calculation. No
new dependency or gesture library; native browser Back remains available.
Mobile Room selection retains a bounded in-memory numeric reading position per
Space/person/role/Room/conversation/permission scope, cleared with session residue.
It reuses use-stick-to-bottom, restoring an explicit reading offset only away
from the tail; desktop following is unchanged. Shared Room drafts opt into the
existing epoch-guarded unmount flush so immediate close/switch does not lose the
last debounced edit. A Room send consumes its accepted draft before parent
callbacks can close the composer. New edits and unsubmitted attachments are
retained. No second conversation stays mounted for this purpose.

Mobile Room navigation exposes whole-thread carry only for the selected existing
conversation, using the same thread reference and audience as the desktop entry.
The drawer and Project chat overlay only pop history entries pushed by their
mounted owner; a direct deep link closes by replacement. Selection/new-thread
navigation follows the drawer pop, so it does not leave a duplicate closed entry.
Widening past the phone breakpoint closes the phone Project chat together with
a drawer open over it (`useConversationOverlay` `close({ with })`): when the
chat's entry was pushed by its owner and the drawer was pushed directly on it,
both entries are popped, so Back then leaves the Project page instead of landing
on a stale `?projectChat=1` entry that closes itself again; a pushed drawer over
a deep-linked chat is popped and the chat closed in place
(`conversation-layout.browser.mjs`, real Chromium Back/Forward).
A chat the person opened and widening carried beside the page stays open when
the window narrows again on that same page (same transcript, no new history
entry) and closes in place; closing it at either width, or leaving the page,
ends the carry. Widening again while a drawer is open over a carried chat pops
the drawer's entry, so no `?conversationDrawer=1` entry is left behind; a wide
screen that reaches a drawer entry any other way (Forward onto a pushed one, a
direct link) pops or closes it the same way. A close whose pop lands on another
entry than expected (an overlay marker copied onto a later entry) closes what
is still open there in place instead of staying pending.
Mobile open/close never changes the remembered desktop sidecar preference.
Project attention belongs to the Project page. The mobile Project chat header
contains the conversation navigation.

Room and direct Agent transcripts, including both Agent Work layouts, open at
the newest message before the first populated paint. The shared scroll hook
follows the end as the transcript or viewport changes size (including a growing
composer and notices). Once the reader scrolls up, it tracks the first visible
message and its offset across reflow, including desktop divider drags. Returning
to the end resumes following.

When the Room already supplies its Project, the shared Project live reader
starts the initial snapshot on subscription readiness or after 250 ms, whichever
comes first; a reader that mounts after those 250 ms starts at once, as does every
reader while the Project stream sits out a failure, when no handshake is under way. Changes
during the read queue one catch-up. A periodic refresh
leaves an outstanding page read alone for up to three refresh intervals. A
standalone Room starts immediately. Known permission changes still dispose
the request scope and protected state, including on an initial denial.

Room messages display before Run details finish. Run status is still read for
the entire page, in one request for up to 50 Runs: `runsApi.get`
(`api/runReads.ts`) sends what is asked for in the same moment together, each Run
once, as one [Run detail set](../modules/client-server-protocol.md#run-read-model-runsrunreadmodelts-runtoout).
A longer list is split, with what is at work and what the newest messages name
first. Each caller still gets its own Run's answer and can leave alone; the
request ends when the last one leaves. A request that waited its turn asks, when it
is sent, only for the Runs somebody still waits for. Only unsent reads are shared, so a Run
read after a command is read after it. The whole tab has at most two such
requests out, and at most six for a single Run, which do not wait for the
others. A server without the set answers 404 for it; every Run it was asked for
then joins those same six.

A read belongs to the Space and the signed-in session (`sessionEpoch`) it was
asked for in. When that session ends (sign-out, expiry, another account), its
reads end with it, sent or still waiting and with or without a signal: requests
are aborted, callers get an `AbortError`, and nothing is sent or delivered under
the next account. Replacing the account handle within a session (a password
change) ends nothing; what is still waiting is sent under the new handle.

One answer carries the whole set, so its slowest Run holds back the others in
it. The server reads the shared records once for the set, but domain gates may
still be read Run by Run, and workspace write rights Project by Project. The
measured drop from 325 statements to 12 is for 25 ordinary Runs only, not a
bound for every page.

Each Run is shown when its own answer lands (`ConversationWindow`, above). A refused Run leaves the screen and is not asked for
again; any other failure keeps what was shown and is read again with the next
page. An answer never replaces that of a read asked for after it. That order is
one for every read of a Run on the page: page reads, polls, the reread after a
command, and the reads of a turn's own controls and of a work's result are all
`ShownRuns.read`, which places a read when it is asked for (`modules/runs/latestRun.ts`).

A page holds each Run once, in the `ShownRuns` of its `ConversationScope`
(`modules/runs/shownRuns.ts`). The transcript, the activity strip, a turn's
controls, quota controls, decision cards and a work's result (`WorkRun`) all draw
that one and read it with its `read`, which shows the later of two answers and gives it to both who asked (to `take`, below); so do the
readers of a Run's code changes (`useRunWorkspaceChanges`) and the outputs drawer. So a Stop beside a turn ends its tag
in the strip at once, also while the turn has said nothing. A control placed on a
page (`ConversationRunControls`) uses that page's Runs; used outside any page it
has its own. `ConversationWindow` only adds which of them are its conversation's:
a background Run some card reads does not become part of the transcript. A Run
followed by several controls (one being cancelled, or one nobody supplies) has one
timer for all of them.

There a Run is not read yet, held, or refused, and refused is not the same as not read
yet. The page has one *access* to a Run (`access`, an `AbortSignal`) from when it may be asked
for until it is refused; a Run given back has another. Whatever is read of a Run goes through `ask`
(`read` for the Run itself) and is kept with the access it was read under, so it is drawn and reported only while
that one lasts (`useRunAccess`, `useRunAccesses`): the turn of a work's result, a direct chat's turns,
code changes and diffs. Several requests that make one reading (a diff's list, file and waits) are one `ask`.

An answer is given to the `take` of whoever asked, in the very step that finds the access and the caller's own signal
still good, and what is made of it (keeping, showing, reporting, telling a panel) is made there. The promise carries no
content, because either can end between an answer and the code that awaits it. It only says how the read ended:
`true` when it was given; `false` when that access was refused, by this read or by anyone meanwhile, also if there is
a new one since; an `AbortError` when the caller's own signal ended it; and any other failure as it is. It settles at
once in the second and third case, also if the request does not (`untilAborted`, the same step for a request that is not
`ShownRuns`', such as a direct chat's send and follow). So an old answer or refusal neither reaches a new access nor is
handed to whoever asked under the old one. A refusal is decided in that step too: it does not count when a read asked
for later has been answered, also when both arrive in the same moment, in either order; a later read that has no answer
yet does not hold the refusal up, and ends with the access.

`refuse` drops the Run, ends its access and its poll, and from then on `read` ends with `false`
without asking, `follow` follows nothing, and a Run supplied by a parent, an earlier
answer or the reread of a command is not taken. A 401, 403 or 404 on any read of the
Run refuses it, unless a later read was answered meanwhile; so does one on the stream
of its turn or on the turn a work's result shows. A settled Run whose turn alone is
refused in a Room is not refused, nor is a summary-only Run. Any other failure keeps
what is shown and may be read again. A refused Run's controls are unmounted, with their
commands and authorization reads, and leave one line saying that the work is withheld;
the other Runs of the page go on. A refused conversation, in a Room or a direct chat, refuses the page as a whole, also
for a card that is mounted only afterwards.
Another person or role has Runs of its own and asks for itself. Within one, a refusal ends in two ways. `reopen`: a
conversation opened again asks for everything again. `restore`: an authorized answer read since names the
Run (`RunListing`: when it was asked for, and the Runs it names). The answers that count are a work and each further page of it
(`useWorkPages`), the check of a conversation (`ConversationDetail`) and a page of the outputs drawer, also when they say nothing
new; `listedRuns` takes the Runs out of them, none from a summary. A Run is given back only when the answer was
asked for after the refusal, and only if it is named: another page of the same work gives back nothing it does not name. Being
named only allows the Run's own read, which may refuse it again; that read is made once for each answer, so nothing loops.
A panel within another with the same access is given back what the outer one is (`contain`).
Runs that were not refused are untouched: no reread, no new poll, no second receipt. Subscribers draw only when their own Runs change;
typing changes none.

For successful replies outside the last ten messages with
rendered rows, turn details load within 400 px of the viewport. Failures,
unanswered Runs and Runs without their own row keep eager reads, as do all
turns when intersection observation is unavailable. Readers can still request
older pages.

What arrives late must not move or redraw what is being read. A saved reply whose turn is not read yet is drawn
through `ConversationTurn` as the turn it will be (`unreadTurn`), with the line its work folds into already in place;
the turn then fills that line in and leaves the reply's elements alone. The last ten rows of a page are drawn first,
in a Room and in a direct chat; the rows above follow in an interruptible render (`useDeferredValue`), and displayed
messages are reported, and older turns looked for, once those are there. Streamdown's code blocks are laid out in full
in a transcript (`index.css`): its 200px estimate for one not yet seen moved the text on the way up.

Reuse / Dependency Check — the opening read uses `useProjectLiveRefresh` and
the existing authorized message cache. Native resize and intersection observers
complement `use-stick-to-bottom` without a new dependency. The Run detail set
follows the conversation status read (repeated ids, a bounded set, one request
for what a page asks for at once). It is batched inside `runsApi.get`, so every
caller keeps one promise per Run; `dataloader` was not added, as it has neither
an abort per caller nor a way back to single reads on an older server.

Direct Agent chat displays the authorized saved messages as soon as their page
arrives. Recent reply turns and unreplied Run states load in parallel. Sending
stays gated until those reads settle and any pending approval is restored.
Its background integration poll requests only the notices in that same message
window. On the Project conversation list, native rows render independently of
mainline Room and import statistics, and imported sessions load on their tab.
A direct Room link found on the first authorized directory page can start its
transcript while the remaining pages populate navigation.

### Agent Work opening and revisit cache

Agent Work starts the authorized messages read alongside its Room or Agent
detail. `openingHistory.ts` hands the pending read to the mounted transcript
only once, after detail succeeds. A Room with a known Project uses the same
Project subscription as the transcript. Each live invalidation immediately
changes its in-memory version, before the coalesced refresh. The transcript
starts a fresh read if that version, the session epoch, cache generation or
viewer and destination scope changed before handoff. The first handshake of the
subscription announces no change: a page asked for before it is shown when it
arrives, and then read once more by its revision. A failed detail discards
the opening read. Regular refresh, send and pagination own their own requests.

On eligible Agent Work revisits the newest-message check also starts alongside
detail. A matching check lets the transcript paint up to ten recent messages
before the full page replaces them. That is so for every transcript that opens beside
its detail, also when the detail answered before the Project was heard: then nothing was
read ahead, and the transcript asks for the page and the check itself. A partial Room preview defers message
location and view reporting until the complete page. Direct chat previews
only user and assistant text. Cards, reading reports and send readiness wait
for normal history and decision restoration. Direct chats use their own
Agent and session keys in the same memory budget, with the direct session
messages endpoint for both reads. A full response always supersedes preview
text, and a transient failure of the direct page clears the preview.


`lib/conversationPageCache.ts` keeps the latest message page of at most
three recently read Rooms or Agent Work direct conversations in this tab's memory only, never in browser
storage: at most 256 KiB serialized in total (128 KiB per entry), each entry
expiring one hour after it was stored, with a timer that removes it even
without a read. Entries are keyed by user, Space, Space role, Room or direct Agent,
conversation and read-only reading. A page carrying image or file
attachments, a page too large to hold, or a page with another conversation's
messages is not stored, and any older copy of it is dropped.

A cached page is a display hint, never authority. On a revisit
`ConversationSurface` shows it only after a fresh `limit=1` read of the same
messages endpoint, which applies the same Room and per-user conversation
gates, has succeeded and returned the same newest message, byte for byte.
A changed newest message drops the copy, so a changed tail is never painted.
The full page read starts at the same time; whichever lands first, the full
page replaces the cached one rather than merging with it. Run state is never
cached: Runs, live turns, queued messages and discussions hydrate from the
authoritative page exactly as on a first visit, and the transcript opens at
its latest message as before.

A 401, 403 or 404 from either read drops the conversation's copy and
everything else the surface holds of the conversation, whether it was shown
from the cache or from an earlier authoritative read (see "The turn stream").
Known access changes (a supplied permission
transition, removing a member, transferring ownership, archiving or unarchiving or
deleting a conversation), logout, a 401 and another tab's logout
(`registerInMemoryResidue`) drop entries. Each read carries a ticket of the
session epoch and an invalidation generation, so a read already in flight when
any of these happens can neither store nor display a page.

Reuse / Dependency Check: reuses the existing messages endpoint and its gates,
`sessionResidue` epoch and in-memory residue cleanup, and the surface's
existing request-lifetime scope. A tiny in-memory map needs no caching
library. No server, wire type or storage change.

Message headers keep the local clock time and add a localized calendar label
for older messages. Their time element exposes the original timestamp and a
full local date and time.

Open conversations refresh while visible and catch up on return to the foreground.
Send, discussion, and queue receipts invalidate earlier list reads.
A Room conversation is read again when its
[Project updates](PROJECT_WORK.md#live-project-read-invalidation) name it: new,
edited or removed messages, the queue, discussions, its title, and access through
its Project. While those are heard and the last read left nothing owed, a timer
read every 20 seconds only checks. Without them (a stream that is down or refused,
a read that failed, a stale turn) the timer reads every 2.5 seconds while a Run is
active and every 5 seconds otherwise. Every one of these reads names the page it
holds (`known_revision`): after the same access checks, an unchanged page is
answered without its messages. A withdrawn access therefore shows at the next
change or check, and any read of the conversation is refused at once.
A timer read is one round until the page and all read for it (Runs, discussions,
older notices) has answered. It can be retried after three intervals and is canceled after
six intervals or when its polling subscription ends. What it had not finished reading
is read by the next round, which goes by what is held; that a round changes the pace,
by bringing a Run at work, does not end it. Returning to the tab ends a round that
is still out, whichever of its reads it waits for, and reads the page at once, or
after a send that is under way. Otherwise visits closer together than the interval
read once. A page read begun by the opening, a change or a command is left alone.
Failed connections and 5xx
answers retry quietly. Three consecutive refresh failures
show one localized notice, and a successful message read resets the count.

The newest message page keeps the server's transcript order. An overlapping full
page replaces the loaded window from its first shared message onward and keeps
the older prefix. A short or disjoint page starts a fresh window. After Retry
is accepted, the next successful latest-page read replaces the visible window
even when a poll or stream refresh wins the race. Superseded failures leave the
transcript, older messages that fill the page appear at their server positions,
and responses to older-page requests from before Retry are dropped.

## Notes in conversation

The composer can insert a link to a Note, a revision or a paragraph. The
picker reads the person's Notes and up to 20 saved revisions. A Project
limits the picker to that Project. The personal Assistant can select across
Spaces. The draft carries a Markdown link with a generic localized label and a
Space-qualified path with the existing version or block fragment. Opening or resolving it still requires current access.

The Sessions directory derives `notebook_chat` from the matching Project,
person, Session and frozen notebook Run input. A renamed notebook keeps its
route. The directory and Recent open the original Project Notes page with
`notebookSession`. That page verifies the Session again before mounting
NotebookChatPanel. Direct send and retry refuse these Sessions.

Scoped Note reads record the exact input receipts, Source revisions and
reader grant generations. The server resolves the actual vendor context on
its Host thread, including a parked launch. An ordinary Room resume defers
the first check and prompt assembly to the Worker’s locked execution claim.
The send receipt covers durable acceptance. Other dispatch paths and job
re-entry retain their checks. Launch bind always checks the actual route.
Access that still holds keeps the session.
Missing or revoked authority requires fresh context. A change racing launch
bind can refuse that attempt. The Web personal Assistant uses its existing
account source record for automatic passages.

Scoped Note evidence lives in the Session under its write lock.
`scoped_note_index.proofs` stores each distinct proof once, including a
refused merge as JSON null. Its `entries` array stores each pair of original
read receipt and proof index once. Both arrays are append-only. Each Run's
`scoped_note_dependencies` value holds inclusive, zero-based ranges of entry
indexes. Consecutive receipts share a range. A later release can extend
the recipient's ranges without changing an earlier Run's evidence.

Resume reads the Session index once per judgement and unions the requested
ranges before resolving references. Every distinct proof of a receipt
participates in the merge. Conflicting grants, invalid references or a missing
receipt withhold the release. One recipient check locks shared Notes in ID
order, checks the whole set for each audience member and reuses identical
reader generations and Source dependencies only within that check. The
Reader capture policy runs when the provenance index contains a matching
capture, including one whose linked Source or Artifact is missing.

A history read fetches the markers separately from the candidate proofs.
The receipts of all returned replies are merged into one Session update.
During launch bind, the same transaction and launch nonce can record the
release judged under the Session lock. Repeated prompt fragments share
one recipient check and per-receipt decisions within that bind. A new bind
attempt checks again. Recording an unchanged release skips the Session write.

Sibling replies, completed delegation results, previous delegated reports
and instructions carrying scoped Notes are judged for the receiving Run.
Queued prompts hold server-side references. The bound launch resolves
them against the current conversation audience, Source consent and model
destination. History tools make the same checks. Each successful transfer
references the original input receipts and the recipient's authority so
a later turn, a relay or a Note write can check them again. Earlier records
without sufficient proof remain withheld.

`conversation.search` and `conversation.read` judge only the earlier Runs
whose replies or Agent text the call could return (`searchCandidateRuns`,
`readCandidateRuns`); every other scoped Run stays withheld unjudged. Within
one call the recipient's gate (route, Source egress, current audience, reader
pins, Room execution) and each receipt with the copy it carries are judged
once and reused by every producer citing them (`ScopedReleaseMemo`); the next
call judges again, so a revocation committed between calls is seen. Each call
runs in one transaction bounded end to end (`CONVERSATION_HISTORY_LIMITS`):
30 s from before it starts to its last statement, covering the locks it takes
first, the judgement of every earlier Run (scoped Note producers and their
receipts, and the personal Assistant's `personal_model_context_runs`), the
result query and the source record it writes. Its statements are sent one at a
time; before each the deadline and the caller's abort are checked, and each
waits for a lock at most 5 s and runs at most 15 s, both cut to what is left
of the 30 s when it is sent (`boundStatements`). After a bound is hit every
later statement is refused, the transaction rolls back and the call answers
the existing retryable `operation_temporarily_unavailable` (503, `HistoryBusy`,
a fixed message naming no record, Run or Source), so a history read holds the
Session, Room or Run rows a send or stop waits for at most that long. The
`COMMIT` itself and pool acquisition (which holds no row) are outside the
statement bounds. On the Run tool channel this answer is HTTP 503 with
`retryable: true` (only for `conversation.search` / `conversation.read`,
`BOUNDED_HISTORY_TOOLS`); the call is still audited as a failed
`action_completed` with that code, which Run degradation
(`governedToolDegradation`) does not count as a refused governed tool.

A manual chat with a Note reader can receive one bounded passage. The server
takes up to three distinctive terms from the assigned question and searches
up to six candidates per term inside the private Note grant or shared
Project scope. It checks the current Room audience, Source lineage and
egress against the actual model launch. A denied, missing or oversized
candidate is skipped. Generic confirmations and continuation instructions
supply no search terms on their own.

## Multi-Agent activity strip and Stop All

`ConversationActivity` renders a left-aligned activity bar between the
transcript and the composer whenever the current conversation has active or
paused Runs, hiding automatically once all of them settle:

- **Every active Run is a tag**: one or many, each Run is a compact light
  tag at its name's natural width, laid out in a row that wraps whole tags.
  The strip follows the visible viewport height (`useActivityStripFit`, which
  tracks `visualViewport` so an open soft keyboard counts). Tags wrap on
  phones and desktop alike, with room for up to three rows, two below 640px height and one below 440px. The strip uses at most
  35% of the visible height. Tags and the notices below them (quota recovery,
  stop errors) each scroll in their own bounded region with a light fade
  when more lies below, so the composer and Send stay reachable. The icon
  carries the ordinary state (spinning while working, paused while queued or
  waiting); only stopping and states that need a person (approval, decision,
  quota) add a short orange or muted word, which a strip under 360px wide
  leaves to the icon and detail. Repeated Runs for the same Agent carry
  `#1` / `#2` ordinals in their own non-shrinking span, so a long name
  truncates without hiding which Run it is. The tag is named once as
  `<name #n> · <full status>`; hovering the name with a mouse, or activating
  it by keyboard or tap, opens a small `Popover` named by the same full name,
  with the full status, a view-only note and any error for that Run; it never
  stops work. There is no summary count or expand menu. On a coarse pointer,
  tags, their Stop and Stop All share a 30px height below the desktop
  breakpoint to keep multiple Runs visible above the composer (44px on
  wider screens). Stop keeps its separate 44px width and divider.
- **Per-Run Stop**: when the viewer has command standing for that Run, the
  tag ends in a borderless filled-square button named `Stop <name>` with a
  tooltip. It reuses `executeRunAction` for that Run only, shows a spinner and
  `Stopping…` while in flight or after acceptance, and stays inside the tag at
  any width. Quota recovery controls and stop/refresh errors stay on the strip
  below the tags.
- **Confirmed Stop All**: with two or more Runs, a low-emphasis ghost action
  at the strip's right, outside the tag scroll, opens (when the viewer controls
  only some Runs it reads `Stop controllable (n)`, which a strip under 480px
  shows as a stop icon with `n/total`, keeping that full name and a tooltip)
  the shared `ConfirmDialog` showing the exact confirmed count and affected targets, freezing those targets on open and
  re-validating current conversation, command standing, terminal/cancelling
  state, accepted-stop locks and in-flight locks on confirm and again before
  each stop wave sends so newly arrived, cross-session, duplicate, unauthorized
  or already-finished Runs are never stopped. Each confirmed Run reuses the
  canonical `run.stop` command (`executeRunAction` in `useRunActions.ts`),
  stopping parent/coordinator Runs before their delegated children to prevent
  `queueWaitingDependencyRunsIfReady` from waking a coordinator that is also
  being stopped, while keeping any still-active child visible and controllable
  if its parent ends first. Partial stop failures and reread failures are
  reported separately as "stop requested" (never claiming a Run already stopped
  on receipt alone), and an accepted stop stays locked against duplicate sends
  even when the subsequent state reread fails. Backend `run.stop` stops only
  the addressed Run (its execution process group and any paired pending
  automatic handoff summary Run); it does not cascade-cancel delegated children.
- **What a Stop lasts as long as**: the Run's *tenure* (`runTenure` in
  `useRunActions.ts`), which is the page's access to it and its standing in the
  conversation. It is taken when the Stop is given: on the click for one Run, when the
  targets are frozen for Stop All. The lock, `Stopping…`, the reread, the errors, the
  Run's part in the Stop All summary and the unconfirmed
  [Agent Work hint](../modules/agent-attention.md) count only while it lasts.
  A hint confirmed by then waits for its result as ever, and what was accepted later still
  has Agent Work read anew, without a hint. After that a command
  already sent is not cancelled, a later wave does not send one, and no answer touches the
  Run, also when the same Run is back. It can then be stopped anew, beside a Stop All still
  waiting for others, and neither command unlocks or answers for the other. While something
  has the Run throughout, none of this applies. Run controls elsewhere (`useRunActions`) go
  by the access alone, so there too a Run refused and given back starts afresh.

## Owner-only organization and transfer

`private_thread_state` is a navigation relation for personal Assistant
Sessions. Both the global picker and the Project entry use the account's
directory. The actual Session, messages, queue, Runs and conversation
execution context remain in their original Space. Room membership never
follows from this relation. A separate chat has a source pointer only.
The browser polls the directory every five seconds while mounted.
Creation cancels any older poll and adds the returned chat until the next
read replaces the directory. Switching keeps other authorized composers
mounted so a late receipt clears the correct draft and an uncertain send
retains its request key. A missing chat hides only its own panel.
A failed poll hides placement details and offers retry in both entries.
Only a successful read can establish an unlinked chat. Access refusal
also removes the open private view until a fresh authorized read. The open
transcript and its Run status use the existing personal read loop. Selection
is per browser profile and account. The WeChat primary resolver never reads
the directory selection.

Reuse / Dependency Check. The existing operation core owns admission,
transactions, fingerprints and receipts. Room membership, audience and
participation repositories, personal model history gates, PostgreSQL row
locks, Node crypto, Zod and the shared Project picker cover the work.
An external messaging queue would duplicate the Room dispatch transaction
and could not decide audience or source authority. No dependency was added.

See [the account commands](../modules/client-server-protocol.md#private-placement-and-reviewed-room-messages)
and [the Room boundary](../modules/rooms.md#personal-assistant-excerpts).
