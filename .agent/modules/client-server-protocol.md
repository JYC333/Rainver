# Module: Client-Server Protocol

## Status
**REST + turn and user aggregate SSE.** Agent-turn SSE:
`GET /api/v1/runs/{runId}/turn/stream`. Host pairing uses WebSocket on
the hosts module. There is no general product event bus.

Workspace integration results use the existing system-message metadata envelope
with `WorkspaceIntegrationNoticeSchema` facts in `execution_details`. The wire
distinguishes queued repair, candidate/verification state and actual integration
outcome. It carries no Host paths, raw repair instructions or private logs;
localized conversation presentation links through the source Space.

Lifecycle DTO schemas expose a named `ZodType<WorkspaceLifecycle>` boundary.
This keeps operation-registry declarations bounded while retaining exact parsed
input/output fields and strict runtime validation. Verify changes with the standard
protocol declaration build, not only a source `noEmit` check.

## Purpose
How the web client talks to `/api/v1`. Unknown paths return the local
404 catch-all.

The browser's [API facade](../../apps/web/src/api/client.ts) re-exports typed
domain APIs. They share [HTTP transport](../../apps/web/src/api/transport.ts)
for identity, Space headers and typed refusals, and
[operation adapters](../../apps/web/src/api/operations.ts) for keyed writes.
[SSE framing](../../apps/web/src/api/streams.ts) is shared by turn reads,
Attention, Project updates and login streams. Each caller owns its event and
refusal semantics.

[Durable status polling](../../apps/web/src/api/pollRead.ts) keeps the
accepted receipt's Space. Host and System commands, Automation runs, Reader
writes and other durable reads use the same browser lifetime checks and
bounded waits. Leaving the surface or ending the session can stop the client
wait without changing the server's command. A deadline or a failed status
read never submits the write again.

The Files & Code recovery-draft and lazy message-owned input-resource contract
is recorded in [ADR 0021](../decisions/0021-files-code-codemirror-drafts-and-input-resources.md).

## Owns
- REST API conventions (request/response shape, error format, pagination)
- Agent-turn SSE
- API versioning (`v1`)

## Does Not Own
- Auth token generation (auth module)
- Business logic behind any endpoint (owning feature module)
- Transport security (deployment / infra layer)

## Conversation Note contracts

- Session list and detail may return `notebook_chat: true`. Use the scoped
  Project Notes route with `notebookSession` set to that Session.
- `notebook_review: true` on a notebook reply or its message metadata
  indicates that a requested edit was withheld. Show review guidance
  without an Undo button.
- The owner can send `agent.update` with only `agent_id` and `note_grant`.
  The latter contains `mode` (off, read or write), nullable `folder_id` and
  the last observed integer `revision`. Refresh on conflict.
- The model's `conversation.notes.read` takes a Note selector, never an
  account selector. Use `notes.list` with `q` for up to four matches.
  Use `notes.get` with `note_id` and optionally `text_offset` and
  `text_version` for a passage. Use `notes.block_reference` with
  `block_id` and optional `text_version` for a pinned paragraph.
  Passage results include `blocks` with `block_id`, `text_offset` and
  `text_end` for up to 64 intersecting blocks located in stored text.
  When the block count or serialized location budget fills, the next
  passage starts at the first omitted block. Follow `next_text_offset`.
  Other reads include revisions, links, backlinks and block backlinks.
- For `knowledge.note.update`, an Agent sends `note_id` and `changes`
  containing `expect_version` and `paragraph`. The paragraph includes
  the exact `before` text without trailing citation arrows, `block_id`
  and replacement `after`. Use an empty `before` for a blank paragraph.
  Omit `block_id` only when initializing a document with no blocks.
  Each supplied `before` and `after` is capped at 1,200 characters.
  To insert, send `block_id`, `expect_version`, `position` and `after`.
  `before` is optional for insertion, including beside longer paragraphs.
  Add `cite_note_id` to link another Note or omit `after` for
  a link alone. Explicit current-turn reads must establish the target
  version and cited Note. Automatic references confer no edit authority.

## REST Conventions (Current)

**Base URL:** `GET /api/v1/...`

**Auth:** Session-cookie identity is current for the web app. Google OAuth is
available when configured. Persisted API keys are feature-gated and disabled.
There is no `api_keys` table. The browser must not keep a leftover key in
`localStorage` or send it after logout. Internal service routes use the server
internal token, not browser credentials. The production PWA service worker
has no route for `/api/`: the browser sends those requests itself, so
authenticated GET bodies are not reused across accounts. In-app `href` values from the server must be same-origin
paths (`/` and not `//`); the browser drops anything else.

Agent, Session, Run, Memory, Proposal and Artifact HTTP routes use the shared
`routeUtils/common.ts` identity adapter for request IDs, refreshed cookies and
identity refusals. Domain handlers enforce object and operation permissions.

**Request body:** JSON with snake_case fields.

Conversation execution preflight includes `available_participant_agents` (Agent id
and `retained_thread`) for current use-authorized Room Agents, independently of
runtime usability. This read projection discloses no hidden Agent's metadata and
grants no write authority; initialize rechecks permissions and participant CAS.
Clients without that optional field use only disclosed bindings/candidates.

Voice drafts use authenticated `GET /api/v1/conversation-inputs/voice` for
availability and multipart `POST` to the same URL for a single audio
`file` (10 MiB maximum). The response contains `text` for the editable
draft. Instance-wide configuration is managed by the instance administrator.


Conversation message requests accept a trimmed `content`/`message` string plus
an ordered `input_parts` array. Text-only requests remain compatible; an
image-only request is valid when the selected runtime/model explicitly supports
images. Image bytes use the authenticated multipart endpoint
`POST /api/v1/conversation-inputs/media` and are referenced in JSON by the
server-issued `media_id`; the browser never sends a Host path or base64 image
body. A composer draft admits up to four images, counting attached images and
uploads in flight. A failed upload releases its slot, and retrying it requires
a free slot before the browser starts another upload. At capacity, retrying shows
an inline alert on the failed image until a slot opens. Historical image bytes
are served only through the authenticated
Space-scoped `GET /api/v1/conversation-inputs/media/{mediaId}` endpoint. The
uploader can also use this endpoint to restore their unexpired pending image
from a draft. Pending media responses are private and must not be cached.
Current-file attachments carry only server-validated saved/draft metadata in
`input_parts` (Folder, Location, relative path, source state, version/hash, and
optional selection). At send time the server freezes the exact bounded body in
an immutable message-owned resource and gives the Run a server-issued resource
id. The initial prompt contains the descriptor, not the body. Agents read or
search it through the Run-scoped `input_resource.read/search` actions; no
generic database URL, Host temporary path, or absolute browser path is exposed.
`input_resource.read` is addressed by line and continued by byte: a line longer
than one read returns a bounded piece ending on a UTF-8 character boundary, and
the cursor `next_line` + `next_byte_offset` continues it on the same line
number. `eof` marks the end; `truncated` means more remains. An offset inside a
multi-byte character, past the line's end, or a `sha256` that does not match the
frozen resource is refused. Reads joined in cursor order reproduce the
resource.
File snapshots already stored on older messages stay readable on retry paths.

Files & Code draft routes use optimistic `draft_id`/`draft_version` mutations;
draft content stays in the authenticated server database and is not carried in
a current-file attachment descriptor. `GET .../file?path=...&convert=utf8` is
the explicit UTF-16 preview request; ordinary malformed/binary reads return
bounded read-only metadata and no replacement-decoded body.

**Response shape:**
```json
// Single resource
{ "id": "...", "field": "...", ... }

// Collection
{ "items": [...], "total": 42, "limit": 50, "offset": 0 }

// Error
{ "detail": "human-readable message" }
// or server-owned route error envelope:
{ "error": "machine_code", "message": "human-readable message", "request_id": "..." }
```

The Web JSON transport reads an error body once, preserves plain-text proxy
errors, and uses the HTTP status for HTML error pages. Request correlation uses
the nested Operation error ID, then the top-level ID, then the response header.

**HTTP status codes:**
- 200 OK — success (GET, PUT, PATCH)
- 201 Created — new resource created (POST)
- 204 No Content — delete success
- 400 Bad Request — validation error (`detail`)
- 401 Unauthorized — missing or expired session, or a refused authentication step. A failed credential check does not terminate the current session.
- 403 Forbidden — authenticated but not allowed (wrong space)
- 404 Not Found — resource not found
- 422 Unprocessable Entity — body parse or semantic validation error
- 500 Internal Server Error — unexpected error
- 503 Service Unavailable — includes transient session lookup failures.

**Pagination:** current DB-backed list routes generally use `?limit=50&offset=0`
with a route-specific maximum.
The Proposal list accepts a single `type` or up to 20 comma-separated `types`.
The latter is one paginated result in review priority order, with an exact total for the combined filter.

**Filtering:** query params matching model field names (e.g., `?scope=user&type=preference`).

**Ordering:** fixed per route; there is no generic `order_by` / `desc` query parameter.

## Conversation session options and model identity

`POST /api/v1/actions/conversation.session_config.save` accepts
`{ agent_id, session_id, runtime_profile_id, session_config, allow_quota_model_switch? }`
and returns a command receipt. `account_choice: { choice, save_as_default? }` and
`idle_summary: { setting, save_as_default? }`, and `clone_config` (null, or one model with an optional effort), are saved alone, without the other fields
([Conversation accounts](rooms.md#conversation-accounts)); the conversation quota read
returns the result as `agent_accounts`. The web client then reads the conversation backend
catalog in the receipt's source Space. If that read fails after the command succeeds,
the settings editor retains a committed-but-unverified state and retries only the
catalog read; it blocks sends and further edits until readback succeeds. A backend
catalog GET reads the saved member selection, so
refresh does not depend on sending another message. Editors keep unsaved
choices separate from execution; Save affects future runs only. Save and a
selection sent with a message are validated strictly; a saved or inherited
selection the backend has since withdrawn is dropped at Run creation instead
of refusing the turn, and `RunTurn.model_selection.dropped` lists it
(`{ id, category, value, reason }`) so the turn says the runtime default was
used. A direct chat
without a Session yet carries its initial selection on the first message and
persists it in that creation transaction.

The same action accepts `{ agent_id, session_id, allow_quota_auto_continue }`
from the person to update their conversation recovery preference independently.
This form omits runtime selections and model-switch consent. The backend catalog
reports `allow_quota_auto_continue` for the requesting person.

Run detail/status and `RunTurn.model_selection` distinguish `requested` from
`reported`, with `pending`, `reported`, or `unknown` observation state. The
reported model comes from ACP after option application, never from the request
or router prediction. An adapter's `default` is a policy rather than a concrete
model and displays as unknown. The existing Turn stream carries
`turn.model_changed` metadata without replacing streamed text or tool parts.

## Run read model (`runs/runReadModel.ts`, `runToOut`)

Run detail and status both report `effective_access_level`. A live poll can
observe a permission change even when the Run's execution status stays the
same. Web discards the earlier detail on a downgrade and reloads the authorized
view. An explicit refusal clears an already loaded detail.

Failed ACP Runs may expose safe `error_json.runtime_failure` evidence (typed
category, RPC/vendor codes, message, observation/reset times, optional phase and
phase elapsed milliseconds) and `error_json.runtime_target` (Host, runtime,
installation, backend mode). The schemas are in `protocol/runtimeFailures.ts`.
The fields inherit Run error-body withholding; summary readers receive neither.
They contain no credential, local path or native session id. Older failures
without these optional fields remain readable.

A Run DTO carries `execution_kind` — `agent` or `provider_task` — and the
client branches on it rather than on a missing field. For a `provider_task`
Run, `agent_id` and `agent_version_id` are **null by construction**: a bounded
Server-side model call has no Agent, AgentVersion or runtime snapshot, and the
database CHECK on `runs` forbids them. `capability_id` is on the same DTO and
names the bounded operation (for example `research.adhoc_analyze`).

The web types say the same (`apps/web/src/types/api.ts`, `Run`). A null Agent on
a `provider_task` Run is not a missing name: where a link reaches one, the web
app presents it as background processing with its status and outputs.

`GET /api/v1/runs/{runId}` (detail only, behind the same Run read gate) also
returns `work_skill`: `{ content_hash }` naming the Rainver Work Skill text the
Run's latest attempt was given, or `null` when it was never dispatched with a
work surface. It is read from `run_tool_identities.skill_content_hash`, written
when the identity is issued and kept after revocation; the token digest is
never returned. The Host adapter's result metadata carries the same value as
`work_skill_content_hash`, but that is a copy, not a second identity source.
The hash names code-owned Skill text rather than Run content, so a summary
viewer sees it too. The Run detail interface omits this backend identifier.

`GET /api/v1/runs/details?run_id=…&run_id=…` answers for up to
`RUN_DETAILS_BATCH` (50) Runs at once (`RunDetailsPage`,
`packages/protocol/src/runDetails.ts`). Each Run named has one item, in the
order asked, saying what its own `GET /api/v1/runs/{runId}` would have said: the
`run`, in full or as a summary, or the `error` status and text it is refused or
fails with. A Run that is not there and one the reader may not see get the same
404, and no Run's refusal or failure changes another's item. A failure keeps its
cause in the server log. Both routes read through `readRunDetails`
(`runs/runDetails.ts`); a single Run is a set of one. One statement applies the
shared Run read rule to the whole set, then each Run passes its own domain gate,
so a page of ordinary Runs costs the statements one Run does, one at a time
(`test/runDetailsDb.test.ts`; measured for 25 of them, 325 statements before and
12 now). That is not a bound for every set: domain gates may still be read Run
by Run, and workspace write rights Project by Project, and the answer waits for
the slowest. The set is the web app's own way to ask for
several Runs; the registered person read is still `runs.get`, for one.

Summary-only Run IO returns an empty event list without reading Run events.
Artifact reference visibility is evaluated independently.

## Current: Run Event SSE

Run event streaming is implemented as:

```
GET /api/v1/runs/{runId}/turn/stream
Accept: text/event-stream
```

The stream carries the turn, not the log it was recorded in. A client gets one
`turn.snapshot` frame with everything so far, then `turn.part_appended`,
`turn.part_updated` and `turn.state_changed` as it happens. A part changes in
place — a tool call finishing updates the part it started as — so a frame's
`part.index` is where it belongs in the list, not a running counter.
`turn.state_changed` carries `blocked_on` alongside `state`, because `blocked`
on its own does not say what the turn is waiting for.
With `x-rainver-turn-text-appended: 1`, a part whose text only went on arrives as
`turn.text_appended` instead of the whole part: its `index`, the `text` after the
first `from` UTF-16 units and the `marks` past those already sent. `streamed: true`
names the live prose, which has no index of its own. A client that does not hold
exactly `from` units of that part opens the stream again and starts from the new
snapshot. Clients released before the header validate frames strictly and get whole
parts.
Each server poll also writes an SSE keepalive comment, including when the turn
has no changes, so long commands and approval waits do not trigger the proxy's
idle read timeout. These comments create no progress events.

Access is re-checked for the life of the stream, not only at connect. Every
write after the opening snapshot — parts, state, live text and keepalives —
leaves from one serial loop right after it re-resolves the opening session
(pinned to the Space it resolved) and the Run's current full read
(`currentTurnAccess`, `runs/turnAccess.ts`); content is read before that check
and written with no await after it. Text deltas are only buffered between
checks and flushed at most every 250 ms, so checks are bounded per connection
by time, not by token rate. The live text is bounded per stream by the delta
bus's own limit (`MAX_BUFFERED_CHARACTERS`, 256 Ki UTF-16 units) and is
all-or-nothing: if it would pass the limit, the bus replay already dropped its
head, or a delta index is missing, the stream withdraws it (an empty `streamed`
text part) and stops collecting it, while parts, state and the persisted reply
keep arriving through the poll — a cut copy is never shown as the text so far.
A live flush is skipped while the response still needs to drain; the next one
brings the client to the whole text. A revocation committed before a check starts stops every later byte,
including text already buffered. The stream then ends with a typed `server.error`
(`TurnStreamErrorSchema`): `status: 401` when the session ended (logout,
revocation, disabled account, a different person behind the request) and
`status: 404` when the Run is no longer readable in full (Space or Project
removal, private, summary-only); a blocked turn's stream ends the same way.
The web turn readers request a session check on a typed 401. HTTP 401
responses from JSON requests, authenticated streams, uploads, image reads
and artifact downloads follow the same `requestSessionCheck` path. Refused
streams release their body. Aborts, earlier session epochs, business errors,
refused passwords and failed reauthentication do not trigger a check.
The identity read itself never requests another check. Only its structured
401 `authentication_required` triggers `auth:required`. See [session
verification and recovery](auth.md#session-verification-and-recovery).

`GET /api/v1/runs/{runId}/turn` is the same projection as a plain read, always
whole: part indices restart at 0 and the reply and Proposals are appended
unconditionally, so a partial read is not something a client could merge. With
`held` it is the read a tab without a stream repeats, and carries only what follows the
parts that tab already has (`FollowedTurnSchema`; [Conversation](../architecture/CONVERSATION.md#the-turn-stream)).
Both forms say what a page may acknowledge once it shows the turn:

- `result_version`: the Run's own result, once the turn ended without a reply. Streams
  carry it only for a client that sends `x-rainver-reading-receipts: 1`.
- `reading_subject`: the exact version of the reply or result it shows this reader
  ([what a page may acknowledge](agent-attention.md#reading-automation-and-result-presentation)).
  Streams omit it, because released clients validate their frames strictly.

Both forms make the stream's access check too, after the turn and the buffered live text
were read and right before the answer is sent. Access that ended meanwhile answers 401
or 404 with no part of the turn; a check that fails answers 5xx, also without it.

Assistant Chat is a two-step use of this transport:

1. `POST /api/v1/agents/{agentId}/chat` returns HTTP 202 with
   `chat_turn_accepted.v1`, including the queued `run_id` and an API-rooted
   `event_stream_url` pointing at the turn stream.
2. The client follows the turn. It ends on `done` or `failed`; on `done` the
   client reads the persisted assistant message, which is the durable reply.
   The turn deliberately does not report `done` until that message exists —
   the adapter returning and the Run going terminal both happen earlier.

   `blocked` is neither. A turn that stops to wait on a person — an
   authorization to grant, a review somebody owes it — is not finished and
   resumes where it stopped, so the stream stays open and the client keeps
   watching. Treating it as terminal sends the reader to fetch a reply that
   does not exist; treating it as ordinary work tells them nothing is
   expected of them. `blocked_on` says which kind of waiting it is:
   `authorization`, `run_decision`, `workspace` — the host queued the
   Run's launch behind another Run writing the same directory, which needs
   nobody and turns back into `working` once the host starts it
   (`modules/hosts.md`, "Location lease") — or `quota`, a Run held in
   `waiting_for_quota` after a subscription quota refusal until its recovery
   admits a successor attempt
   ([Runs and outputs](../architecture/RUNS_AND_OUTPUTS.md), "Attempts,
   cancellation, and supervision").

There is no Chat-specific streaming endpoint and no polling execution path.

## API Versioning

- Current: `v1` prefix on all routes
- Breaking changes → increment to `v2`; maintain `v1` for one release cycle
- Non-breaking additions (new fields, new endpoints) do not require version bump
- Frontend must gracefully handle unknown event types and extra JSON fields

## Invariants
- Browser data calls run inside `RequireAuth`; server identity resolution and
  object visibility remain authoritative.
- Most product routes are space-scoped through identity, request context, path,
  or query/body fields. `/me/*` routes are intentionally user-scoped
  cross-space aggregates and omit active-space params.
- Unknown `/api/v1/*` routes fail closed through the local 404 catch-all.
- Internal `/internal/*` routes are service-authenticated and are not browser
  product APIs.
- Error responses must be client-safe and never expose stack traces.

## Related Files
- `server/src/modules/` — REST route modules
- `server/src/server.ts` — app entry and CORS config
- `server/src/modules/auth/` — session/auth route and identity handling
- `apps/web/src/api/client.ts` — current REST client
- `apps/web/src/types/api.ts` — web-local API/view types during protocol alignment

## Related Modules
- [product-shell.md](product-shell.md)
- [server-status.md](server-status.md)
- [agents.md](agents.md)

## Authentication protocol

The auth client uses the explicit `/api/v1/auth/*` facade. Login and recovery
errors are intentionally generic. Registration authority is carried in a
short-lived claim secret returned by the invitation/bootstrap intent endpoint;
the invitation token itself is read from a URL fragment and never sent in a
request URL. Session-management DTOs contain a server-owned session id and
metadata, not a cookie token or database digest. Password recovery returns no
raw link to an unauthenticated caller; an instance admin or the local sole-admin
CLI retrieves a manual link exactly once.


## Agent Attention read API

`GET /api/v1/me/lists/:list` (`packages/protocol/src/allSpaces.ts`) answers one of
`activity`, `proposals`, `tasks`, `boards`, `memory`, `knowledge_items`, `knowledge_sources`,
`focus_areas`, `source_items`, `artifacts`, `sessions` or `plans` over every active
membership; another name is 404. It takes that list's own filters plus `limit`
(1–200, default 50) and `offset` (the two together at most 20,000), and returns
`{ items, total, limit, offset, has_more, spaces }`. Items carry `space_id` and keep
the one-Space order across Spaces. `total` is the sum of the Spaces' own totals, or
null where the list has none (`activity`, `plans`); use `has_more` there. `spaces`
gives each Space's `status` (`ok` or `failed`) and `total`. To continue, repeat with
the next `offset`; rows changed between requests can move, as in one Space's list.
`GET /api/v1/me/plugins/effective` returns `{ spaces: [{ space_id, plugins }] }`, for each
active membership the map `GET /api/v1/plugins/effective` answers in that Space. The web app
reads it once for every reader on the page, every 30 seconds while the tab is shown and again
when a Space is joined or left (`apps/web/src/modules/plugins/useEffectivePlugins.ts`).
`GET /api/v1/me/reading` takes `view`, `favorite`, `q`, `sort`, `limit` (1–100) and
the `cursor` it returned. A cursor whose access, or whose filter's rows (favorites, read, given back to pending), changed is 409 and an invalid one
422: read again from the first page. A cursor of an earlier release, or used with
other filters, is 409 as well. It is opaque, at most 12,000 characters, and travels in the
request line, which the frontend's nginx takes up to 8 KB. So it holds one snapshot time
and the few shared places of the merged order, and per Space 10 bytes, or 26 once the
Space has shown a row (`frontendSupport/readingCursor.ts`): about 6,000 characters for 161
Spaces. A list added here needs a one-Space person read
with a page of up to 200 rows and a unique last sort key.

The session-authenticated `/api/v1/me/agent-attention` list, `/item` reader and
`PATCH /read-state` use the shared protocol DTOs; see
[Agent Attention](agent-attention.md) for query fields, child cursors, complete
counts, retention and 409 reading conflicts. Each selected Space is reauthorized;
no body user identity or operation descriptor grants authority.

`GET /api/v1/me/agent-attention/stream` uses the existing streaming edge and
SSE headers. Shared `AgentAttentionStreamFrameSchema` describes snapshot,
invalidation, resync, heartbeat and denied frames. Each carries a connection-local
`seq`, opaque equality-only `version`, complete unread-work count, optional
replacement 50-work personal page and at most 100 content-free revision notices.
`counts` carries the complete five group totals even when `page` is null
(optional on the wire for compatibility with older frames). Frames (and the
`/snapshot` fallback, which clients validate as a frame) omit each Run's
`status_version`, because clients released before it validate frames strictly;
the list, item and conversation reads carry it. They carry each work's `activity`
only for a client that sends `x-rainver-work-activity: 1` (`activity=1` on
`/snapshot`), `active_session_ids` only with `x-rainver-unread-prompt: 1`
(`unread_prompt=1`), and the page's `conversations` only with
`x-rainver-attention-conversations: 1` (`conversations=1`), for the same reason. Pages of
the list carry the first two for every client, and `conversations` only with that header.
`unread_count` follows
[When unread is prompted](agent-attention.md#when-unread-is-prompted) for every client. With
`x-rainver-attention-changes: 1` an invalidation carries the changed works and the
window's `order` instead of the whole page, with `conversations` only when they moved, and
an unchanged window is confirmed every 10 s instead of every two; `GET
/snapshot?known_version=` omits a window the client already holds.

A page's optional `conversations` names the
[Conversation status](agent-attention.md#conversation-status) of every conversation its
works name; one it leaves out has nothing to show. `GET .../conversation-status` returns
the same for up to 50 named conversations. An unread status names its unread versions in
the optional `unread_states` (at most 20; empty when they cannot all be named). The status
read sends these, and the `version` of the state it was read in, only with the same header.
So does the list with the optional `version` and `unread_count` of a page, which every page
of the viewer's own unfiltered current works then has: the name and the complete count a
frame of that state has beside its page. Without them a client must not work out the count
from the difference between two pages.
Pages,
frames and status answers are comparable readings: order any two by `as_of`, never by
arrival ([One reading per conversation](agent-attention.md#one-reading-per-conversation)).
`x-rainver-work-outline: 1` asks a current list for outlines, up to 2,000 works in one
page, so a list page may hold more than 100 items only for a client that asked. Outlines
always come with `conversations`, which name what they leave out.
`POST .../views` refuses with 409 `attention_scope_changed` when a source joined or left
while the command was admitted; nothing was written.

Invalidation omits an unchanged personal window; snapshot/resync includes it. Count changes and
as_of alone do not resend the window. Backpressure waits for drain with at most
one pending frame; it does not signal disconnection. Non-2xx stream responses
raise ApiRequestError with the actual HTTP status. `GET /snapshot` returns one
silent authorized snapshot as JSON for failed-connection fallback. These user
reads set `includeSpaceContext: false`; every source is independently authorized.
No Last-Event-ID replay, global sequence, Turn body subscription or new event log
is implied. Reconnect and sequence gaps require a new snapshot. The browser
client reuses `readServerSentEvents`, including multiline data/chunked CRLF,
and forwards AbortSignal; no parallel SSE parser exists.
See [Agent Attention](agent-attention.md#global-aggregation-and-delivery) for the
connection-owned two-second reread, visibility checks, bounded notices and
browser delivery/freshness behavior.

Agent Work items and conversation statuses may include `workspace_integration_status`. Current values are `waiting`,
`preparing`, `verifying`, `merging`, `merged`, `no_changes` and `needs_attention`.
The list reports `preparing` while a native prepare is pending and `verifying`
when its candidate is ready for checks. The shared reader applies workspace
batch visibility before ranking status. To
return `merged`, it requires both an integrated root batch and a recorded
merged commit. Verification alone does not establish publication. Workspace
Changes views may include `integration_at` for the selected batch detail.

## Conversation source-Space options

The Room/Session conversation, Run command/read, Proposal, input-media/file and
retrieval-switch clients accept optional request options carrying `spaceId` and
`signal`. Existing signatures remain callable without them, defaulting to URL
active Space through the original request helper. Conversation surfaces pass an
explicit source through the entire subtree; no code switches the global Space
for an operation and switches it back. Image XHR upload and authenticated Blob
reads, Artifact export, accepted direct-chat streaming and persisted-message
readback preserve the same explicit scope and cancellation. Retry retains the
existing Idempotency-Key behavior. No automatic network resend was introduced.
See [Conversation](../architecture/CONVERSATION.md) for component ownership and
request lifetimes, and [Runs and outputs](../architecture/RUNS_AND_OUTPUTS.md) for
shared web Run commands.

For an open direct chat, `GET /sessions/:id/messages?view=workspace_integration`
returns only workspace integration system notices within the requested visible
transcript page. The ordinary session read gate, page boundaries and ordering
apply. To recover a settled turn, `GET /sessions/:id/messages?reply_to_run=:runId`
reads its single assistant reply on the visible branch, even outside the latest
page. An absent reply returns an empty array. The filters are mutually exclusive.
An unfiltered request returns the ordinary message page.

Both Room file-reference and generic input composers pass explicit scope to
searchFiles and Folder tree/locations/file reads. Independent search and panel
signals are combined with `lib/mergeAbortSignals.ts` (AbortController listeners),
without requiring AbortSignal.any or throwIfAborted at runtime.

Room streams and Run commands release merged-signal listeners on normal completion
by aborting their own request controller; they leave the source panel signal live.

### Notes workbench

The browser requests `GET /api/v1/me/notes` and `GET /api/v1/me/notes/organizer`
without a Space header. [MyNotesQuerySchema](../../packages/protocol/src/myNotes.ts)
defines source, Project, source folder, personal folder, hashtag, status, view
and text filters. The account's favorites are filtered on the server. The page
holds up to 30 authorized summaries. For the next page send the exact UTC
microsecond timestamp and Note ID in `before` and `after_id`. An ordered
personal folder also sends the last row's position in `after_rank`.
The server reads by the same three keys, never by offset: Notes withheld by their
Source leave before the page is cut, and it reads on after the last row, further
each time, until the page is full. `readMyNotes` decides `can_edit` for the whole
page at once (`spaceObjectWriteDecisions`). The graph and a personal folder's order
take every match in one statement per Space, so their statements do not grow with
the number of Notes, except that Source lineage is asked for 250 Notes with
provenance at a time and the graph opens bodies a hundred at a time. The
organizer returns the personal `inbox` and ordinary team `source_folders`
separately from personal and Project folders. Restored labels use batches of
up to 30 IDs in `starred` and match both source and Note ID. Background tabs use the list
with one ID in `starred`, the original source and `lookup=all_states` to check
`can_read_content` and `can_edit` without fetching the body. The workbench uses
`GET /knowledge/notes/:noteId?editor=true` for ordinary full reads. Project
Notes uses `editor=project` for the same authorized detail as the Space
reader, including oversight and summary levels. Both request
`current_user_can_edit` from the write gate. A summary returns false for
both flags and null for `content_json`, `plain_text` and `content_hash`.
An editor read may add `plain_text=fallback`: `plain_text` is then left out when
`content_json` is a document with content, which already holds the same words,
and kept when the editor has to build the document from it. The web client sends
it with every editor read. Without it the response is unchanged, so a tab still
running an earlier build keeps the field.
`body=omit` on an editor read leaves out `content_json` and `plain_text` under
the same access checks. It is for an editor holding the body it has just saved.
The `knowledge.note.update` receipt carries `stored_as_submitted` when a body
was sent: true only if the stored document equals it, false when the server
added block IDs, removed embedded copies or worked out other text. An earlier
server omits the field, and a missing or false value means read the whole Note.
A missing personal row still allows a Project detail check. An HTTP refusal alone
cannot authorize local draft deletion.

`GET /api/v1/me/notes/graph?root=…&citations=only` returns just `incoming`
and `outgoing` for a readable active or archived Note. This mode accepts no
folder, Space or Project filter. Omit `citations` to request the diagram.
`GET /api/v1/me/notes/preview` accepts the previous ETag in `If-None-Match`.
Keep the displayed preview only on 304, clearing the validator with the
preview on failure. See [personal references](knowledge-base.md#personal-references-and-graph).

`PATCH /api/v1/me/notes/organizer` uses the standard keyed operation receipt.
Its typed mutations manage the current account's reference index. For
`reorder`, send the target Note, personal folder and `up` or `down`. Under
the account lock the server swaps the adjacent readable entries, breaking
rank ties by descending update time and ID, then assigns consecutive ranks. The read and
write surfaces carry `Cache-Control: private, no-store`. Note content and
lifecycle actions use the original explicitly scoped endpoints.
See [personal reads](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md#8b-personalview-me-cross-space-aggregation).

### Web Agent Attention consumer

`agentAttentionApi` in `apps/web/src/api/client.ts` uses the shared protocol query,
item, page and read-state contracts for list/item/PATCH. All three omit the active
Space header and forward AbortSignal; a source Space is explicit in the typed
query/body. `modules/agent_work/` consumes the server groups, complete counts and
opaque list/child cursors. The optional Run summary `agent_name`, `runtime_key`
and `started_at` fields provide bounded list display without per-row detail reads.
No API accepts a composed work_key or operation-supplied URL. Reading conflicts
preserve the returned current state and trigger an item refresh, not a retry that
acknowledges newer unseen content. Selected conversation/Run APIs still carry
their explicit source Space. The user-level aggregate stream above supplies only
collection invalidation/summary, not conversation content. Replies and exact-source
Run/authorization/Proposal commands retain their existing owning endpoints; no
second sender or execution watcher is introduced.

## Reading API usage

Use typed `informationDigestsApi.reading(spaceId, query, projectId?, {signal})`
for personal or Project views (`pending`, `read`, `all`). Forward the opaque
`next_cursor` unchanged only within the same Space/user/Project/view/search;
409 means restart from page one. Search is literal. Counts and group membership
are server-authoritative; do not combine per-source pages in a client cache.
Use `readingState` for read/restore/private dismissal and re-read the authorized
window after success; failures clear stale content. Preference GET/PUT changes
only the current user's default-off Project inclusion setting.

For fixed history use personal/Project edition lookup with explicit `date`;
GET never generates. Backfill is explicit and scope-authorized. Forward a full
reading card's `reader_origin` through `readingHref` to the shared Reader
(`from` becomes the document request's `origin`); summary-only cards do not link.
Project candidates, Source annotations and Research Reading List links explicitly
use project origin. `readingReturnTo` accepts only the enumerated local reading,
Sources candidates/settings, research reading-list and exact personal/Project
daily-edition destinations. Daily links retain the snapshot date; Project edition
returns must match the link’s explicit `projectId` context, independently of the
SourceItem’s own Project. This UI context grants no access. These UI
query parameters do not replace the Reader's current server authorization.
See [Information Digest](information-digest.md#unified-reading-projection) for
routes, pagination, state and immutable edition semantics.

## Opt-in operation entries

Stage-2 operation integration exposes authenticated `GET /api/v1/queries/:opId`
and `POST /api/v1/actions/:opId`. The only enabled production registration is the
metadata query `system.actions.list`; legacy registry visibility is insufficient
to enable another action. Query input is an encoded JSON `input` query parameter
(default `{}`); responses are private/no-store and never use unchecked 304s.
Success uses `{status:"succeeded",data}`, mapped approval uses 202
`{status:"pending_approval",proposal_id}`, and errors use a nested typed `error`
object with code/domain/message/metadata/retryable/request_id. Core commands
require an explicit Idempotency-Key; current caller/visibility checks run again
before stored results are released. The Web `queryOperation`/`callOperation`
helpers preserve existing session/Space headers and nested error status/code.

Agent Calls keep the existing Run bearer and immutable grants. Migrated entries
use the operation adapter; others retain their legacy result/error behavior.
`rainver call <action> --idempotency-key <key> [input]` explicitly reuses logical
retry identity across separate calls, with a distinct transport correlation id
per attempt. Default calls still mint fresh keys, and writes are not retried
automatically. Older file-bridge Hosts refuse explicit-key mode before dispatch.
Central replay is available only for migrated commands; this is not a promise
that legacy operations became centrally idempotent. See SYSTEM_ACTIONS and
ADR 0028 for canonical approval and migration enablement constraints.

## Running-turn additional input

`GET /api/v1/runs/{runId}/live-input` returns `{available,binding_id}` with
`Cache-Control: no-store`. The authenticated Space-scoped Run owner/instructor
may `POST` the same path with `{binding_id,content}` (UUID binding; trimmed
1–8000 characters). These shared DTOs are defined in `protocol/src/acp.ts`.
The binding identifies the active physical Delivery, never a native session.
Response: `{state,message_id,delivery_id}` where state is `injected`,
`not_injected` or `unconfirmed`. A missing/changed/ended binding returns409;
ordinary visibility/standing failures remain404/403. Malformed input returns422.
The message is saved before Runtime Context authorization/delivery; an outcome
failure can therefore leave a saved message. Clients keep the draft, explain
uncertain delivery and never automatically resend. This process-local command
requires the same worker affinity as Run cancellation. It has no public CLI
operation or separate generic agent authority.

Automation fire uses the strict keyed core POST adapter and returns HTTP 202
with an operation receipt containing `job_id`, rather than an immediate Run or
native report. The Automation-owned `fire-requests/:jobId` reader supplies the
current-authorized result and distinguishes pending/completed/failed/unknown.
The web client's `fire` method waits through that reader; `requestFire` and
`fireRequest` expose the asynchronous contract. See [automations](automations.md).

## Browser connector

`GET /api/v1/me/connectors/browser` returns personal Hosts, owned Agents,
running turns, owned Tasks, schedules and grants. POST accepts exactly the `BrowserManagementSchema`
variants in `packages/protocol/src/browserPage.ts`. Detect has only a Host ID.
Connect, monitor and disconnect take a personal Host and exact channel.
Grant selects an Agent, at most one of Run, Task or Project, default browser and HTTPS
origin, optional site pairs, schedule and permissions. Commands select an
approved pair by one-based site number. Run overrides precede Task grants
then Project grants and then standing defaults. Only a server Task source with a matching
task_runs link selects its Task. Pause, takeover, resume and revoke take
an owned grant ID. Pause, takeover and revoke close the server gate before
contacting the Host. Resume confirms the Host state outside the transaction
and reopens the gate only at the current grant revision. An authorization-only
resume allows a fresh inspection. It provides no page result.
A revoked Run or Task override leaves a denied marker so a default cannot take over.
The maintenance migration invalidates previous credentials. No credential,
page data or arbitrary MCP call is accepted by these endpoints.

Run tools remain `browser.page.use` and `browser.page.interact`. The server
checks the verified launch, instructor, Agent owner, membership, destination,
tool grant and both Host identities. It dispatches a typed `browser_request`
over the selected personal Host's authenticated socket. Only that Host's
matching `browser_reply` can finish it. Transport loss gives no automatic
retry. Recheck the live authority and grant at sensitive result release,
write Run taint and `agent_data_read_logs` and keep images private through
the existing Run file transport. Control matches are launch and grant scoped.
`page_changed` may carry a content-free `reason`, naming the rule that held
the page back (`BrowserPageStopSchema`). A Host sends it only to a server of
at least the same version: update the server first or together.
The normal operation policy and audit still apply. Generic action grants
cannot authorize a browser, a site or an operation on their own.

A Project grant (`project_id`, stored as the grant's `task_key` with
`settings.project_scope`) returns original content, captures and controls in
its owner's own manual conversation turns in that Project, Room turns
included. It holds one site and rejects sharing, scheduling and delegation.
With `existing_tab`, the grant ID is the Host task for every turn, so the tab
selected at connection serves successive turns. Heartbeat reconciliation hands
it back when no turn is running. The grant must name a readable active Project in the
Agent's Space where the owner is a member. Delegated, Task and scheduled Runs
skip it. The server removes `project_scope` before dispatch, so a Host needs
no update. The answer keeps the conversation's audience.

A private manual direct turn or an owned, standalone private Task Run with a
locally selected tab grant can receive original content. Dispatch takes the
private Task's visibility for this grant with either Server or remote Runtime
Profiles. A shared inspection requires opt-in and returns a bounded character count reconstructed
by the server. Additional summary consent permits bounded link counts
and fixed keyword flags. Shared control discovery returns only allowlisted
labels. Outside a Project grant, captures, point clicks and focused targeting remain private.
Delegated operations intersect matching parent and child grants
and explicit permission at both ends. See [Host constraints](hosts.md#browser-connector)
and [usage](notifications.md#browser).

## Calendar API usage

The [Calendar module](calendar.md) reads the visible date range with explicit
Space and time-zone context. Its editor sends keyed HTTP writes through the
shared operation transport and rereads the range on success.

## Personal Notes sync

`POST /api/v1/knowledge/notes/offline` uses `OfflineNoteRequest` and
`OfflineResponse` in `packages/protocol/src/offlineNotes.ts`. Use the normal
account transport and explicit personal Space header. Send the matching
`account` and `space` in every request. Responses are private and uncached.
`list` returns the complete authorized inventory, including trashed Notes,
and visible collections. A null base requires a detail read. Remove absent
clean copies only after receiving a complete list. `read` returns one Note
and its server-issued Yjs state. `push` carries a stable operation UUID
and one change. Keep the exact request across uncertain responses. A conflict
includes the authorized current version. Send `resolve: true` for reviewed
changes. A status restore can name a `folder` in the owning Project. The
optional base field `bodyScope` separates body admission from unrelated
metadata changes. Only `replayAtHead: true` proves a replay still represents
the post-write head. Treat `offline_scope_changed` and `account_switched` as
session failures even when their HTTP status resembles a Note refusal.
Only 403 and 404 responses carrying `offline_note_denied` identify a
Note-scoped denial. The identity check can return an unmarked 403 and a
client must preserve its drafts on that response.
`download` requires the source
Note and the upload operation UUID. See [Sync and conflicts](sync-and-conflicts.md).

Note detail includes `restore_status` from the server's pre-trash status.
Collection update and delete accept an optional `expect_updated_at` for an
exact folder write. Create and update receipts carry `updated_at` for a
dependent offline operation to use as its baseline. New delete receipts
include `reparented`, with each moved ordinary child's ID and exact `before` and
`after` timestamps. The client may advance an unattempted child operation
only when its expected timestamp equals `before`. Old receipts may omit the
field and cannot advance a child's baseline.

The offline reader projects legacy blank and plain-text Notes into a document
with paragraph content. Its binary blocks correspond to that document. If a
legacy read had previously stored empty binary state, the corrected generation
fences requests using that state. An unavailable body returns 422 and cannot
complete device readiness. `POST /api/v1/knowledge/notes/offline/merge-suggestion`
takes `OfflineMergeSuggestion` and returns one suggested paragraph. The manual
review and its checked write remain separate. Personal folder edits replay the
existing collection actions with durable operation keys and client-generated
collection IDs.

## Personal conversation and Room routing

The [owner-only Web assistant API](agents.md#additional-web-assistant-conversations)
keeps omitted session targets on the primary conversation. POST
`/api/v1/me/assistant/threads` accepts an empty object and an Idempotency-Key.
The successful command's data and each GET directory item have the
`PersonalAssistantThread` shape. Neither endpoint takes a client-selected Space.
The [Room chair](rooms.md#conversation-chair-and-explicit-instructions)
is a per-conversation execution choice, separate from Host and placement.

The personal conversation read includes `queue` with a `recipient` name per
pending delivery for existing Sessions and `participants` on both the main and
additional Web threads. Alongside revision, chair and member names,
`invitation_names` lists readable, active standard Agents owned by the caller
in the Personal Space outside Projects. The server checks uniqueness,
eligibility and runtime again on invitation. The existing turns POST
accepts `queue: true` and the displayed `after_run_id` to wait for a reply, `withdraw` with the pending request
id and empty text, or `participant_revision` with one exact instruction to
apply a roster edit. A private send carries the displayed `routing_revision`
so that an intervening chair change cannot redirect the draft. The initial
roster exists before the first main conversation send. Missing routing versions
are accepted only for this unchanged initial roster. Pasted or dictated messages
use `literal: true` and cannot carry a roster edit. By default these messages
go to the chair. For mixed input, a literal message with `routing_revision`
may supply `typed_end`, the length in UTF-16 units of the hand-typed prefix
of the trimmed text. Only complete leading member names within that prefix
can change delivery. The server resolves names against the current roster
and includes the boundary in the request digest. Each action has its own
request id. Replay with that
same id after a lost receipt. An accepted send returns a Run id or queued
status. A roster edit or withdrawal returns changed status. Each queued
recipient has its own release receipt. A retry cannot append another copy.

### Private placement and reviewed Room messages

All paths below are under `/api/v1/me/assistant`. Use the signed-in person
without a selected Space header. Each POST takes an idempotency key. Retry
an uncertain outcome with the **same** key and input. A receipt confirms
the operation at that time. Read the directory for current placement.

* GET `/threads` returns `items` (additional Web chats) and an optional
  `primary`. Each has `session_id`, `created_at`, `primary`, `busy`,
  nullable `source_id` and nullable `project` (id, space_id, name). A missing
  or inaccessible Project yields no Project metadata. A failed directory
  read means placement is unavailable. Hide stale entries, offer Retry and
  keep polling. Clear the private view on access refusal.
* POST `/threads` accepts an optional `source_id` for an explicitly separate
  chat. It returns the new Session id and creation time. POST `/threads/link`
  takes `session_id` and a readable active `project_id` or null to unlink.
* POST `/transfer/preview` takes the private `session_id`, a `target` with
  `space_id`, `project_id`, `room_id`, `conversation_id` and `agent_id`,
  a required `summary` (8,000 characters maximum), and `history` (0–20
  selected text rows in transcript order with id, role and exact content).
  Render the 16,000-character maximum message with protocol `transferText`.
  The rendered JSON separates the trimmed current request from quoted
  history (role and exact text only). Review the returned Project, Room, conversation, recipient, chair, Host,
  audience names and restriction before sending. The latest preview for a
  source expires after five minutes. Treat revision fields as opaque.
* POST `/transfer/send` takes exactly that input plus `preview_id`. The
  browser uses the preview id as the send key. Only one use can dispatch.
  On a changed audience, changed text, superseded or expired preview, review
  again. A 409 with metadata code `conversation_turn_in_progress` means
  active or queued work prevented preview or send. For this and other
  definitive Room refusals (409/422/429), keep the draft and obtain a new
  preview after recovery. A refused key may replay that refusal.
  After a lost reply retry only the identical request and key. A hidden
  or unavailable receipt does not prove non-delivery. Hide preview details
  and check the Room before considering any new send.
  Continue at the target Room's conversation URL. No history subscription
  or target-side read of the private Session is created.
