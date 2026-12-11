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
(optional on the wire for compatibility with older frames). Frames (and the
`/snapshot` fallback, which clients validate as a frame) omit each Run's
`status_version`, because clients released before it validate frames strictly;
the list, item and conversation reads carry it. Invalidation omits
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

Both Agent Work item DTOs and `GET /api/v1/projects/:projectId/conversations`
may include `workspace_integration_status`. Current values are `waiting`,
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

The [locally installed browser extension](../../apps/browser-extension/README.md)
connects a browser profile to a Rainver account. The Connectors page reads
`GET /api/v1/me/connectors/browser` and issues a two-minute, single-use
invitation via `POST /api/v1/me/connectors/browser/binding`. Using Chromium's
isolated extension world, the extension sends a same-origin
`POST /api/v1/browser-page/exchange` from a signed-in Rainver tab or installed
Rainver PWA in the same browser profile. This uses the page's normal proxy
and account sessions. The exchange requires the authenticated person and
a pairing invitation or saved browser credential that belongs to that person.
The extension stores the credential locally, and Rainver stores its digest.
`DELETE /api/v1/me/connectors/browser` revokes the binding and pending
invitation. A new successful pairing replaces the previous credential.

The toolbar action supplies the selected tab through the browser's `activeTab`
permission. The extension polls through the signed-in Rainver page while
both windows are open. Closing the share or Rainver page, leaving the target
tab's origin, losing the account session, or missing a heartbeat ends the
attachment. After re-opening Rainver and signing in as the paired account,
select the tab again with the existing pairing. The connector holds one
attachment per person. The relay reuses the existing exchange, account
session, and CSRF gate and requires no additional dependency.

The state response includes an opaque `share_id` for the current attachment.
The Connectors page passes it as a query parameter on page commands and clears
old results when the attachment changes, including replacements at the same
origin. Requests naming a superseded share return a disconnect status.

The account can inspect and navigate at
`POST /api/v1/me/connectors/browser/page`. The `browser.page.use` operation
uses the message sender's connector in an active, manually started Agent chat
or Room turn. It checks the current Run launch and conversation access before
delivery and again before releasing page content through the controlled read
audit. Ordinary page inspection does not by itself block authorized workspace
integration or public source collection. Room replies use the conversation's
existing audience. Inspection reads visible text. Outside forms, this includes
ordinary rich-text editors and explicitly note-labelled read-only and
plaintext-only editor bodies. Only eligible same-origin links outside field
containers are numbered. Form values, masked and recognized sensitive fields
stay excluded. The navigation state
belongs to the calling Run launch or the Connectors page. The bridge retains
its command and result in process memory for the exchange only.
On selection the server advertises `supports_continuation`. Extension 0.4.0
can then return a `page.next_cursor` for the next 12,000-character part;
pass it as `cursor` on `inspect`. Parts use one bounded snapshot held in the
extension. Document navigation, caller changes and fresh inspections invalidate
its cursors. The final part sets `truncated: true` if the capture hit its
60,000 UTF-16 code unit or 5,000 text-node limit. Older pairings with a client
or server lacking pagination retain the single-part response.

Extension 0.5.0 and later recognize `supports_interaction` in the selection response.
The extension panel creates a fresh authenticated attachment when its owner
enables or revokes interaction. The default and older clients remain read-only.
The separate `browser.page.interact` Run command uses the normal command
receipt, fail-closed policy audit, live launch grant and sensitive-read outward
write gate. Its arguments cannot change the attachment grant. Extension 0.6.0
adds `list_controls`: it returns up to 60 visible eligible controls as kind and
label, with an `occurrence` number for repeated labels, and never field values
or page text. `prepare` selects one visible control of the requested kind and
exact label (plus `occurrence` when the label repeats, otherwise `ambiguous`),
returning only a random handle. An `occurrence` is bound to the document,
address and candidate set of the same caller's latest `list_controls`, and only
numbers that list actually returned are usable (a later repeat beyond the
60-item cut, or any number for a label the list returned without one, is
`no_match`); if that list is missing or the candidates for the
label changed, prepare returns `controls_changed` and the Agent lists again. Click and plain text insertion
consume that handle in the original document, attachment and caller context.
The extension reports `prepared` only when its panel actually holds the handle
for the current document. Eligible click targets are buttons, ARIA
button/option/link/menuitem/tab/treeitem items, same-origin links that stay in
the tab, and submit buttons whose form submits to the same origin in the same
tab. Such a form submits by GET or POST only and has no password, file,
payment-card or one-time-code field. The effective target counts the page's
`<base target>` when a link, button or form sets none. Every click is
dispatched as a plain cancelable `click` event rather than a mouse event: page
listeners run, but no native link, form, summary or popover default can run,
whatever the listeners change during dispatch (for example turning a plain
button into a submit button). A listener that cancels the click, changes the
address or removes the control has handled it, so a page that holds a link or
form for confirmation keeps it in place. Otherwise the extension checks the
control's own default from its state after dispatch and, only if it stays on
this site in this tab, follows the link or submits the form's entries (with the
clicked button) through a form it built; a cancelled submit event also counts
as handled. A submit button submits only the form that owned it before the
click was dispatched. A destination moved to another site, tab or form
(including another same-site form, or a form given to a button that had none),
or a button changed to reset, is reported as `target_expired` without
submitting. Because only those defaults
are reproduced, controls inside a link, button, summary or label and buttons
with `popovertarget` or `commandfor` are not offered, and listeners that
require mouse-event fields such as `button` see none (a router link that then
ignores the click is followed as an ordinary same-site navigation). Link `ping`
and per-link referrer attributes are not reproduced, and forms with file
entries are refused. Control names use rendered text outside form fields and outside any
field ancestor; hidden, missing or field `aria-labelledby` references are not
used as names, though any label source still marks a control sensitive, as
do `placeholder`, `aria-placeholder` and `data-placeholder` each, whichever
source supplies the name. Text targets are text and search inputs, textareas and
editable regions (editing hosts of `div`, `span`, `p`, `article` or
`section`). Sensitive, masked, password, file, autofill-coded,
cross-site, download and new-window controls are skipped. Extension 0.6.1 with
a server advertising `supports_interaction_feedback` reports `no_match`
(no eligible control of that kind and label), `too_many_controls` (over the
1,000-node scan limit), `controls_changed`, and `target_expired` (the handle is
missing, expired, replaced or no longer eligible) instead of `page_changed`;
with older servers it keeps `page_changed`.
Extension 0.7.0 lists editable fields before clickable controls, so the
60-item cut cannot drop a field behind a long toolbar or menu, and with a
server advertising `supports_focused_field` marks the page's focused entry
`focused: true` (older servers receive the list without the mark).
The focused control is listed first, ahead of other fields and the cut;
an occurrence stays its document-order position among that label's
candidates (1 to 1,000, the scan limit), so the focused entry can carry an
occurrence above 60 although the list still holds at most 60 entries; only
occurrences the list returned can be prepared. Servers advertise
`supports_wide_occurrence` for such numbers; with an earlier server the
extension leaves entries numbered above 60 out of the list and marks it
`truncated`.
`prepare_focused` binds the page's focused element when it passes the same
text-target checks (visible, hit-tested, outside guarded forms, not
sensitive, masked or autofill-coded) except that it may have no label or
placeholder; its id, name and other attributes still go through the
sensitivity check. Otherwise `no_match`. A nameless input or textarea is never
listed; a nameless editable region is (extension 0.9.1, below).
Extension 0.9.1 supports common rich text editor bodies without a protocol
or server change. An editable region with no name source is named with the
fixed label `(unnamed editor)`, which carries no page text, and is listed,
prepared and bound through focus under it (repeats get occurrences; the
focused one is marked). A field is hit-tested at the centre of its part inside
the viewport, so a body taller than the viewport qualifies, and anything there
inside it (a paragraph, link or widget) counts as the field; click targets keep
the centre-and-nearest-control rule. An editable region may hold nested text
structure and protected non-editable widgets (`contenteditable="false"`
subtrees) but no `input`, `textarea` or `select`; one nested in another editor,
including in a widget of one (such as an editable caption in a protected
figure), is not offered. Text goes in at the caret through `insertText` only
where the editor itself is editable: a caret inside one of its widgets, or
inside an element between the caret and the editor marked read-only
(`aria-readonly`), disabled (`aria-disabled`), hidden (`hidden`, `inert`,
`aria-hidden`), masked (`-webkit-text-security`), autofill-coded or sensitive
by its name sources (labelling and describing references, `aria-label`,
`title`, `id`, `name` and placeholders), is refused as `target_expired`
before focus could move it, with the editor unchanged. Because Chrome writes
at the earliest equivalent position, a caret at the start of a text node or
between nodes is also checked against the element of the preceding rendered
text in the same block (text typed just after an inline element joins it), so
a caret right after a restricted part is refused while one right before it
writes beside it. A selection is collapsed to its end so nothing in the editor
is replaced, and that final caret, with the element the text would land in,
is checked again after focus (a page focus handler may have moved it). Guarded forms, sensitive name sources, masking,
autofill purposes and the same-document, same-address and single-use handle
rules are unchanged; links and buttons inside an editor are not clickable.
Editors that act only on trusted keys, or show a read-only body that becomes
editable on a click, remain unsupported.
`insert_text_and_enter` consumes a text target, inserts the text, rechecks that
the same field is still focused and eligible on the same address, then
dispatches one Enter as untrusted `keydown`, `keypress` and `keyup` with
`key`/`code` `Enter` and legacy `keyCode`/`which` 13. Page key handlers run;
the browser performs no native default, so there is no line break and no
implicit form submission (a form needs its submit button clicked), and
handlers that check `isTrusted` ignore it. Before `keypress` and `keyup` the
same field must still be connected, focused, eligible and on the same address;
a cancelled key or a handler that navigates, removes the field, moves focus or
leaves the field ineligible ends the sequence (still `acted`). Clicks first
dispatch an untrusted primary-button `pointerdown`/`mousedown`/`pointerup`/
`mouseup` at the control's centre (mouse events only when `pointerdown` is not
cancelled, as in browsers), for menus that open on `pointerdown` and options
that select on `pointerup`; these have no native default. Each later pointer,
mouse or click event goes only to a control that is still connected,
eligible (visible, hit-tested, enabled, same label) and on the same address;
otherwise the press counts as handled (`acted`), as for an option that closed
its menu on `pointerup`, and no further event is sent.
Extension 0.6.1 answers both new actions with `page_changed`, which an Agent
would read as a page change. Extension 0.7.0 therefore adds
`focused_field: true` to each plain poll once a server advertised
`supports_focused_field_poll` (never on select, disconnect or result exchanges,
which reject it with 422). This is negotiated apart from
`supports_focused_field`: an intermediate server (741a96907) advertised only the
latter and rejects the poll field, so with it the extension keeps plain polls
and sharing continues, and the server delivers `prepare_focused` and
`insert_text_and_enter` only to such a poll; otherwise the command finishes
`unavailable` without reaching the extension, which keeps any prepared target.
The release gate also audits `prepare_focused` outcomes as match observations.

Extension 0.8.0 adds `capture` to `browser.page.use` (not to the Connectors
page route, which answers 422). On selection the server advertises
`supports_capture` and `supports_masked_capture`. Extensions 0.8.0/0.8.1 add
`capture: true` to plain polls after the former; the server still accepts
those polls (sharing and reads continue) but never delivers a capture to them,
because their masks are not verified against the captured frame. Extension
0.8.2 adds `masked_capture: true` to plain polls only after
`supports_masked_capture` (both fields are rejected with 422 on select,
disconnect and result), and the bridge delivers a capture only to such a poll,
otherwise answering `capture_refused`/`extension_update_required` without
reaching the extension.
Extension 0.9.0 captures the shared tab itself, in front or in the background,
with `activeTab` plus `tabCapture` (no `offscreen`, host or `tabs` permission).
The tab-capture grant comes only from the person's invocation of the extension
on that tab (toolbar button or its shortcut) and ends when the tab leaves the
site, like the share. For each capture the panel reads the viewport size from
the top-level document, calls `tabCapture.getMediaStreamId({targetTabId})` for
the shared tab only and opens it in the panel itself with video only (no
audio track), bounded to the viewport's device pixels (larger bounds letterbox
the frame). It never activates, focuses or switches a tab or window. While
the stream is open the browser renders a background tab as visible (its
`visibilityState` turns `visible` and frames run), and hidden again once the
stream closes. The panel waits up to 3 s for a first frame (none:
`tab_not_visible`), then scans that same `documentId` (waiting up to 1 s for
the tab to turn visible), takes up to three frames until one shows this
capture's masks, rescans, checks the tab's address, and closes the stream in
every outcome before replying. Ending the share (Stop sharing, the tab
leaving the site or closing, the panel closing) ends a capture in progress at
once: its tracks stop synchronously, a stream that opens afterwards is stopped
as it opens, and no later step requests a stream or frame or injects a scan,
except removing the masks of a scan already started (once that scan returns,
in the same `documentId` and only for the capture's token, without rescanning
the page; the final rescan belongs to a completed capture); the result is
`unavailable` and is not delivered. There is no continuous recording. Extensions
0.8.x used only `activeTab` and `captureVisibleTab` and required the shared
tab to be the active tab of a non-minimized window. A minimized window was
exercised only under Xvfb without a window manager, where Chromium still
rendered the tab; on a real desktop, a tab the browser does not render
produces no frame with the masks and is refused.
Because the browser does not say which frame it captured, extension 0.8.1
binds the masks to that frame: after the first scan it paints the regions
black, plus a random black-and-white marker of eight 8 px blocks in the
top-left corner, in a closed shadow tree of a top-layer manual popover the
page's styles cannot reach; it rescans before every frame while they are shown
and removes them after the final scan (or after 5 s if the capture never
ends). A later scan in the same document takes over its capture: after every
wait, before it scans, paints or watches, the earlier scan checks that it still
owns the capture and otherwise refuses with `page_unstable`, removing only its
own overlay and listeners. The image is released only if every marker block and every region is
black or white as painted in the captured frame (the marker is painted above
the regions, so a region's part under the marker corner is checked through
the marker blocks), so the frame was painted while
this capture's masks were shown, each such frame preceded by an identical
scan. The person briefly sees the black regions and marker during a capture.
A navigation, an address, scroll, resize,
visibility or masked-region change in between (including one in a single
frame, or the overlay being closed), or a frame without the marker and black
regions, refuses with `tab_not_visible` or `page_unstable`; nothing is
returned. Not covered: a page script that deliberately moves its own field
after the frame callback and restores it before the next one (a page can show
such values in ordinary text anyway). Before the image leaves the
extension it blacks out, with a 2 px margin (regions end at the root scroll
bars), password and file inputs, fields
whose name sources (labels, `aria-label`, `aria-labelledby`,
`aria-describedby`, placeholders, `id`, `name`, `title`, `type`) match the
sensitive pattern, fields with an autofill purpose other than `on`/`off`,
masked fields, every field of a form holding password, file, masked,
payment-card, one-time-code or password-autofill controls (judged by the
form's associated controls, `form.elements` including controls outside it that
name it with `form`, plus the controls inside it, and by the autofill field
name after section, billing/shipping and contact tokens), and every iframe,
frame, embed and object. Open and
closed shadow trees are scanned (`chrome.dom.openOrClosedShadowRoot`); only
that lookup is limited to HTML elements, because the API throws for SVG and
MathML elements, which cannot host a shadow tree. Those elements are otherwise
checked like any other: one that is itself a field (a textbox, searchbox,
combobox or spinbutton role, or `contenteditable`) and explicitly sensitive by
its name sources, autofill purpose or masking is blacked out, and the walk
enters their children, so HTML fields inside an SVG `foreignObject` or MathML
`mtext` are masked as anywhere else
(extension 0.9.0 and earlier aborted the scan on any SVG or MathML element
and reported every such capture as `page_changed`). More
than 50,000 elements, a pinch-zoomed visual viewport or an image that does not
match the viewport refuses with `cannot_mask` or `capture_failed`. A scan that
throws, whether before the masks are painted, in a per-frame rescan or in the
final rescan, refuses with `cannot_mask` (the masks are removed), never with
`page_changed` or `page_unstable`, which stay for real document, address,
scroll, layout or masked-region changes. The panel logs only the failed stage
and the error name to its own console; the result carries just the reason, so
no protocol or permission change is involved. The image is
at most 2,000 px on its long edge and 4 MiB of base64 (PNG, else JPEG), so the
exchange body limit is 4 MiB plus 128 KiB. A returned `image` is released and
audited exactly like an inspected page (sensitive read of this share, launch
and Run), and does not block interaction.

The Run tool server returns an image only to a Host whose hello declared
`run_tool_image_files: 1` (Linux and macOS daemons with the file tool bridge);
otherwise it answers `capture_refused`/`host_update_required` before sending
the command. That Host's bridge writes the bytes as a 0600 file
`browser-page-use-capture-<uuid>.png|jpg` in the Run's tool bridge directory,
keeps at most eight, deletes them with the bridge when the Run ends and
replaces `image` with `image_file` (`path`, `mime_type`, `width`, `height`), so
the bytes never reach command output; an image it cannot verify becomes
`capture_refused`/`capture_failed`. The file is outside `RAINVER_OUTPUT_DIR`
and is not collected as a Run output. The Agent opens it with its own
image-viewing tool; because the file name carries the action id, that call
and its image output are reduced like `browser.page.use` before any event log
persists them, whether the runtime names the file in the call's title, input,
`locations`, content, raw output or error; image output is withheld even
before the file is named (see [CONVERSATION](../architecture/CONVERSATION.md)).
The release gate audits control lists and prepare outcomes (prepared,
ambiguous, no match, too many controls, changed controls or page changed) as
direct sensitive browser match observations of this Run, launch and attachment;
they remain subject to the outward-write gate.

Interaction is available to the instructing person's own Run while the share is
interactive. That person's ordinary inspections of the shared tab, in this Run
or inherited from earlier turns of the conversation, never block it, so the Agent
may inspect, list controls, act, save and inspect again to verify. The command
refuses with a 409 `operation_conflict` whose message explains the reason and
whose `metadata.code` is `browser_interaction_other_source` when the Run holds
a sensitive read of another source (for example Gmail), another person's browser
read or, alongside a match, personal memory or another person's content; or
`browser_interaction_other_share` when this Run's matches belong to an earlier
attachment. A later message in the same conversation inherits only ordinary
reads and continues on the current share. Launch, Run origin, grant or access
failures stay `operation_not_found`.
Same-origin navigation, including SPA route changes and reloads, keeps the
attachment and its interaction setting; earlier targets and inspection cursors
expire. Leaving the origin, closing the tab or panel, stopping the share or
turning off interaction ends it as before. From extension 0.9.0, switching
to another tab of the same window does not: list, prepare and act are injected
only into the shared tab (acting only into the prepared `documentId`), which
may stay in the background; the page is not activated or focused (its own
focused element can change for text insertion). Navigation stays limited to
the same-origin links and back steps above. Other outward actions keep the normal
sensitive-read policy. An action acknowledgement confirms dispatch. Persistence
and backlinks need separate evidence from the site. Browser dispatch can precede
a timeout or failed receipt commit. Inspect the site before repeating an
uncertain action. See the extension guide for editor restrictions and
reauthorization.

## Calendar API usage

The [Calendar module](calendar.md) reads the visible date range with explicit
Space and time-zone context. Its editor sends keyed HTTP writes through the
shared operation transport and rereads the range on success.
