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

## REST Conventions (Current)

**Base URL:** `GET /api/v1/...`

**Auth:** Session-cookie identity is current for the web app. Google OAuth is
available when configured. Persisted API keys are feature-gated and disabled.
There is no `api_keys` table. The browser must not keep a leftover key in
`localStorage` or send it after logout. Internal service routes use the server
internal token, not browser credentials. The production PWA service worker
uses NetworkOnly for `/api/v1/*` so authenticated GET bodies are not reused
across accounts. In-app `href` values from the server must be same-origin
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
body. Historical image bytes are served only through the authenticated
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

**Pagination:** current DB-backed list routes generally use `?limit=50&offset=0`
with a route-specific maximum.
The Proposal list accepts a single `type` or up to 20 comma-separated `types`.
The latter is one paginated result in review priority order, with an exact total for the combined filter.

**Filtering:** query params matching model field names (e.g., `?scope=user&type=preference`).

**Ordering:** fixed per route; there is no generic `order_by` / `desc` query parameter.

## Conversation session options and model identity

`POST /api/v1/actions/conversation.session_config.save` accepts
`{ agent_id, session_id, runtime_profile_id, session_config, allow_quota_model_switch? }`
and returns a command receipt. The web client then reads the conversation backend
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

The web types say the same (`apps/web/src/types/api.ts`, `Run`), and the Runs
page uses the pair: `runActorLabel` renders a `provider_task` Run as
"Bounded provider task · <capability_id>" with a `provider task` badge, instead
of the "Agent unavailable" it shows for an `agent` Run whose Agent name did not
resolve. A null Agent on a `provider_task` Run is not a missing name.

`GET /api/v1/runs/{runId}` (detail only, behind the same Run read gate) also
returns `work_skill`: `{ content_hash }` naming the Rainver Work Skill text the
Run's latest attempt was given, or `null` when it was never dispatched with a
work surface. It is read from `run_tool_identities.skill_content_hash`, written
when the identity is issued and kept after revocation; the token digest is
never returned. The Host adapter's result metadata carries the same value as
`work_skill_content_hash`, but that is a copy, not a second identity source.
The hash names code-owned Skill text rather than Run content, so a summary
viewer sees it too. The Run detail interface omits this backend identifier.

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
Each server poll also writes an SSE keepalive comment, including when the turn
has no changes, so long commands and approval waits do not trigger the proxy's
idle read timeout. These comments create no progress events.

Access is re-checked for the life of the stream, not only at connect. Every
write after the opening snapshot — parts, state, live text and keepalives —
leaves from one serial loop right after it re-resolves the opening session
(pinned to the Space it resolved) and the Run's current full read
(`currentTurnStreamAccess`); content is read before that check and written with
no await after it. Text deltas are only buffered between checks and flushed at
most every 250 ms, so checks are bounded per connection by time, not by token
rate. The live text is bounded per stream by the delta bus's own limit
(`MAX_BUFFERED_CHARACTERS`, 256 Ki UTF-16 units) and is all-or-nothing: if it
would pass the limit, the bus replay already dropped its head, or a delta index
is missing, the stream withdraws it (an empty `streamed` text part) and stops
collecting it, while parts, state and the persisted reply keep arriving through
the poll — a cut copy is never shown as the text so far. A live flush is
skipped while the response still needs to drain; the next one carries the
whole text. A revocation committed before a check starts stops every later byte,
including text already buffered. The stream then ends with a typed `server.error`
(`TurnStreamErrorSchema`): `status: 401` when the session ended (logout,
revocation, disabled account, a different person behind the request) and
`status: 404` when the Run is no longer readable in full (Space or Project
removal, private, summary-only); a blocked turn's stream ends the same way.
The web turn readers raise `auth:required` only for the 401. Every authenticated
web SSE client (`turn`, Agent Attention, Project updates, Host/ordinary-tool and
subscription login streams) cancels an unopened response's body and, for an HTTP
401, raises the one `auth:required`, deduplicated by session epoch and skipped
for an aborted request; in-stream business errors (a vendor login failing) never
sign the browser out. The non-JSON control-plane reads — the image upload XHR,
the image blob read and the Artifact export download — use the same
`signalAuthRequired`: the epoch is captured when the request is sent, so a 401
for a request sent before a sign-out (including another tab's) never signs out
the next login, and an aborted request's 401 is ignored.

`GET /api/v1/runs/{runId}/turn` is the same projection as a plain read, always
whole: part indices restart at 0 and the reply and Proposals are appended
unconditionally, so a partial read is not something a client could merge.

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
(optional on the wire for compatibility with older frames). Invalidation omits
an unchanged personal window; snapshot/resync includes it. Count changes and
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

Both Room file-reference and generic input composers pass explicit scope to
searchFiles and Folder tree/locations/file reads. Independent search and panel
signals are combined with `lib/mergeAbortSignals.ts` (AbortController listeners),
without requiring AbortSignal.any or throwIfAborted at runtime.

Room streams and Run commands release merged-signal listeners on normal completion
by aborting their own request controller; they leave the source panel signal live.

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

## Calendar API usage

The [Calendar module](calendar.md) reads the visible date range with explicit
Space and time-zone context. Its editor sends keyed HTTP writes through the
shared operation transport and rereads the range on success.
