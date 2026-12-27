# Module: Activity Inbox

## Status
**IMPLEMENTED** — model, service, and API routes live in `server/src/modules/activity/`.

## Purpose
Raw-input layer (L0). Everything entering the system lands as an `ActivityRecord` first — never directly as memory. External input must enter Activity before it can become memory.

## Owns
- `ActivityRecord` model
- `PgActivityRepository` (`repository.ts`: CRUD, review/archive status transitions, source trust inference) and `PgActivityConsolidationRepository` (consolidation)
- Activity API routes
- Activity inbox UI (`ActivityInboxPage.tsx`)

## source_kind / source_trust Values

Canonical `source_kind` / `activity_type` values: `user_capture`,
`chat_message`, `external_chat`, `file_import`, `web_capture`, `run_event`,
`project_folder_event`, `system_event`, `external_source`, and `source`. Input
aliases such as `user_input`, `manual`, `agent_run`, `task_log`,
`workspace_event`, `imported_chat`, `file_capture`, and `voice_capture` are
normalized at ingest (`task_log` and `workspace_event` to `project_folder_event`).

Default `source_trust` by kind:
- `user_capture`, `chat_message`, `external_chat`, `file_import` → `user_confirmed`
- `run_event`, `system_event`, `project_folder_event`, `source` → `internal_system`
- `web_capture`, `external_source` → `untrusted_external`
- Unknown/empty → `untrusted_external`

If `ActivityRecord.source_trust` is already set to a valid enum value, that value wins.

## Key Model

See the [ActivityRecord model](activity.md#key-model). Pointer records with an
`aggregate_key` are excluded from consolidation. The Inbox and record details
use the same destination for known pointers.

## API Routes

```
POST   /api/v1/activity                    — ingest
POST   /api/v1/activity/upload             — keyed multipart upload intent (202; single-attempt Job)
GET    /api/v1/activity                    — list (filters: source_type, status, project_folder_id, project_id; pagination: limit, offset)
GET    /api/v1/activity/{id}
PATCH  /api/v1/activity/{id}/review        — mark as reviewed (status=processed)
PATCH  /api/v1/activity/{id}/archive
POST   /api/v1/activity/{id}/consolidate   — keyed activity.consolidate command for one record (no body)
```

For a batch, `memory.consolidation.run` accepts optional `activity_ids` and
`batch_limit`. Its retained `POST /api/v1/memory/consolidation/run` adapter
returns a queue receipt. The requester reads the authorized result through the
[Memory request reader](memory.md#maintenance-and-consolidation-commands).

The list also accepts `for_user_id` for the authenticated user. A different
user ID returns 403.

Marking a record as reviewed runs the status-only `activity.review` command.
Send an `Idempotency-Key` header with an empty body or `{}`. Success returns
HTTP 200 with the updated Activity record in `data`. A retry with the same key
and input returns the stored result only if current access still permits the
operation and its result.

## Flow

```
raw input → ActivityRecord (status=raw, source_trust assigned)
    → POST /activity/{id}/consolidate (or batch consolidation run)
        → empty content → processed
        → Memory retrieval create-safety pre-dedupe (duplicate → processed)
        → Project record not readable by every Project reader → stays raw (awaiting share)
        → one reviewable Memory Proposal created with provenance_entries;
          ActivityRecord status=proposals_generated in the same transaction
    → user approves proposals → ProposalApplyService writes MemoryEntry
```

Daily Sources post-processing also emits pointer rows into Activity:

```
source_post_processing_run succeeded
    → upsert ActivityRecord(activity_type=source, aggregate_key=source:briefing:<source_channel_id>:<local_date>)
    → Inbox row opens /library/digests/<source_channel_id>/<local_date>
    → review/archive clears the notification without deleting Library content
```

These rows are notification pointers only. `payload_json` carries
`briefing_date`, `source_channel_id`, `source_connection_name`,
`post_processing_run_ids`, `artifact_ids`, `decision_counts`, and `run_count`;
`content` states the decision counts and that the briefing is read in
Library — never digest or run-summary text. A private connection's briefing is
`private` to its owner. Older pointers that only name a connection open
`/library/digests?briefing_date=<local_date>`, which lists readable source run
briefings for that day under each rule's time zone.
Any other briefing is `selected_users`, granted to the
channel's current digest subscribers whom the connection still admits; each
re-surface re-grants it and revokes it from anyone who has since left, so a
person who unsubscribed keeps what was delivered but is not told about new
briefings. Opening it re-checks the connection's read gate in Library. The per-source toggle is
`source_connections.config_json.daily_inbox_briefing`; when absent, emission is
enabled if the source channel currently has at least one active
post-processing rule. Existing reviewed rows are re-surfaced to `raw` when a new run lands for
the same source local day.

Project source bindings emit the same shape, one row per Project per local day:

```
source item matches an active project_source_binding
  and its Project link is created or reactivated
    → upsert ActivityRecord(activity_type=project_source_collection,
                            aggregate_key=project_source_collection:<project_id>:<local_date>)
    → Inbox row opens /projects/:projectId/sources
```

The individual `source_items` never enter the Inbox. Emission is gated per
binding by `project_source_bindings.collection_notifications_enabled` (default
true). A known item routed again (a connection re-scan, extraction finishing)
does not re-surface a handled or discarded row to `raw`: only a new or
reactivated link counts as collected.

For operational alerts configured to resurface on change, an identical replay
keeps the original timestamps and Inbox position.

Gmail monitoring notices (`operational_alert`, `pointer_type =
gmail_monitoring_health`) are one private row per mailbox or application
automation, for its owner alone. `problem` and `state` select the translated title
and text (`activityText`); an unknown problem keeps the server's words. A mailbox notice opens
the Gmail connector. One about application updates adds the reason its fixed code stands for and opens the
owner's rules that need attention there. A relapse or recovery too soon to announce corrects the row in place
(`OperationalAlertService.amend`): its handled state stays. When they appear: [Sources, Notices](sources.md#new-mail-monitors-gmail-v2-first-version).

Briefing change notices (`operational_alert`, `pointer_type =
briefing_changes`) are private per-recipient pointers: one per briefing scope
and person, with a generic title and no Project on the row. Project notices open
the Sources Overview (`tab=digest` redirects to `tab=overview`), where
`ProjectComposition` reads the Project Reading composition via `reading-compositions`.
Personal notices open `/library/reading`, where `PersonalBriefingPanel` reads
the signed-in person's own briefing under current access rules.

Following collection commits a private `following_updates` pointer for its
owner only when new topic memberships or newly delivered cited changes were
committed. There is one pointer per Following/person, shared with meaningful
published theme deltas for the current theme audience. Empty checks, collection
replays and unchanged results do not re-surface a handled pointer. The pointer
contains navigation/provenance only, never article or theme text; it opens the
personal or Project Following page, which re-authorizes access. Review/archive
clears the notification independently of article/change read state and Run history.

Source recommendation rows open the pending recommendations on the Sources
page (`/sources`). Reviewing or archiving the pointer
does not change `source_channel_user_subscriptions`; Follow, Dismiss, Mute,
and Unsubscribe are handled by Sources.

## What enters the Inbox row by row

The Inbox is the queue of things **a person has to decide about one at a time**.
That, not "is it raw material", is the admission test — Project source items and
a hand-typed capture are equally raw, and they belong in different places.

| Input | Volume | Who decides its fate | Inbox form |
|---|---|---|---|
| User capture (any of the four capture destinations that stay `raw`) | one per act | the user, per record | one row each |
| Source items matched to a Project | up to hundreds a day | nobody, per item; they live in the Project's Sources surface and its corpus | one aggregate pointer per Project per day, toggleable |
| Daily digests, source recommendations | one per source per day | the user, per notification | one aggregate pointer |

Both directions of getting this wrong are silent failures. Admitting source
items row by row buries the user's own captures under machine volume and the
queue stops being reviewable at all. Aggregating user captures into "3 things
captured today" drops the per-record decision the queue collects.

Project-owned raw material stays in **the Space's one queue** — but that queue
has these mountings, because checking on a capture is something done from inside
the Project and bouncing out to the Space Inbox to do it cost the reader their
place every time:

| Surface | Scope |
|---|---|
| `/activity` (Activity Inbox) | every Space the person belongs to (`GET /me/lists/activity`); each record is opened, reviewed and archived in its own |
| `/spaces/:spaceId/activity` | the whole Space; a Project filter the reader can set and clear |
| `/projects/:projectId/sources?tab=raw` (Raw material; `/projects/:projectId/raw` redirects here) | pinned to that Project |

One queue, one implementation: both render `ActivityQueue`, which owns the
filters, the records and the review/archive actions. When the list request
fails, the queue clears the rows, shows the error in a toast and offers an
inline **Try again** button. The button retries the same page in place with the
current Space, status and Project filter. A successful empty response at a
nonzero offset fetches the previous page with the same filters. If the first
page is empty, the queue shows the status-specific empty state. For Raw, both
mountings show **No captures yet** with their own guidance, and only the Space
Inbox offers **Open Capture**. A second implementation
would be free to drift on what "reviewed" does, which is the entire content of
the pipeline — so a Project surface that needs different framing adds a header,
not a queue. The pinned mounting takes its Project from the route and ignores
`?project_id=`, so the address bar cannot retarget a Project's page at another
Project's material.

Both mountings page over authorized records in the same order. Quick Capture's
View action opens the exact Activity receipt in its recorded Space when there
is no note to open.

In the Space Inbox, rows with a Project show a clickable tag with its name when
available and `project` as the English fallback. The tag makes a capture's
Project ownership visible. Clicking it sets `project_id` in the URL. The header
filter's clear button removes that parameter and keeps the status filter. The
pinned mounting omits the row tag because every row belongs to the same Project.

## Invariants
- `ActivityRecord` is L0 raw event layer; it is not active Memory
- ActivityRecords become memory only through the Proposal → ProposalApplyService path
- `agent_inferred` activities cannot produce active semantic memory or policy without explicit user accept
- Activity-derived proposals carry Activity provenance in `provenance_entries`
  and set `source_activity_id` on the pending payload. Readers fold that id
  into the provenance list. Accepted Memory provenance is `provenance_links`.
  Do not treat `source_activity_id` as the accepted provenance record.
- Consolidation is idempotent: visible Memory duplicate checks run before proposal
  creation, and only a `raw` record is eligible, so the proposal insert and the
  record's move to `proposals_generated` in one locked transaction prevent a
  second proposal for the same record
- Direct and batch consolidation lock the same Activity row and recheck its
  eligibility inside a transaction. Proposal insertion and status change commit
  together. A retrieval pre-dedupe failure is contained by the existing
  `bestEffortStep` savepoint and still permits proposal creation; failure
  reporting never overwrites a concurrent archive or successful consolidation.
- The Inbox holds pointers, never content (BOUNDARIES B24A). A module that
  wants user attention delivers a clearable notification row here; the
  content itself lives in that module's own reading surface (e.g. the
  Library reading surface at `/library` for Sources-derived digests and items).
  Do not grow Inbox detail rendering into a general-purpose reading UI.
  Pointer rows use `aggregate_key IS NOT NULL` and are excluded from
  Activity-to-Memory consolidation.
- Machine-volume input enters only as an aggregate pointer; only records
  requiring a per-record human decision enter row by row. There is exactly one
  raw-review queue per Space and one component implementing it
  (`ActivityQueue`) — a Project surface mounts that queue pinned to its
  `project_id`, it does not get a queue or an implementation of its own.

## Related Files
- `server/migrations/`
- `server/src/modules/activity/`
- `server/src/modules/memory/`
- `apps/web/src/modules/activity/ActivityQueue.tsx` (the queue itself)
- `apps/web/src/modules/activity/ActivityInboxPage.tsx` (Space-wide mounting)
- `apps/web/src/modules/projects/ProjectRawMaterialPage.tsx` (pinned mounting, rendered as the `raw` tab of `SourcesAreaPage.tsx`)

## Related Decisions
- [0003-memory-proposal-flow.md](../decisions/0003-memory-proposal-flow.md)

File/voice capture uses `activity.upload` and its typed queued intent, not an
immediate saved-record response. The Activity owner worker alone creates the
record after file storage, with current authority, mandatory audit and Job
completion in one transaction. See [Activity](activity.md#file-and-voice-upload)
for transport bounds, replay, byte privacy and crash cleanup limits.

Project publishers can pair a private Inbox pointer with an optional personal
WeChat reminder. See [Notifications and personal connectors](notifications.md)
for preference, delivery and retention behavior.

PhD Application operational alerts open their current destination from the Inbox
list and alert detail. Core Task pointers and scoped application or batch
identifiers resolve under current access. The server resolves these destinations
from `source_task_id`, `application_id`, or `batch_id`. Alerts without a currently readable
destination still open their own Inbox detail. The view uses the server’s
resolved path.

The Activity list accepts the `operational_alert` filter for system-generated
rows. The PhD Opportunities area takes one server snapshot of unread batch reminders
per results visit. Archive requires the batch's announced titles to match
unambiguously to its observations and have appeared in the foreground viewport.
At archive time, all matched rows must still be rendered and at least one must
still be in the viewport. Direct visits match against the
initial batch and opportunity lists. Filters can reveal those results during
the visit, while background refreshes cannot add candidates to its snapshot.
An explicit batch visit only matches that batch. Overview, history, search
directions, empty results, and position details leave reminders unread.

Project access and visibility are rechecked before archiving each eligible
reminder. A temporary failure can retry while viewing the results, using the
same command key. The snapshot boundary is the server's Activity read, so an
alert saved while that initial request is in flight can be included. Browser
clock skew does not shift the boundary.

New PhD matches remain private Inbox notifications and also appear in the
recipient’s Project Updates. The Project event stores only a reference to the
Inbox item. The Updates reader resolves batch links via current access rules.
Archived notifications can remain in Updates as history. New-match notices
are excluded from Needs attention, including notices sent before this change.
Search pauses and deadline changes still follow the operational alert path.

Activity detail scopes initial reads and post-consolidation refreshes to the current
record, Space and signed-in session. Changing records also clears generated proposal links.
