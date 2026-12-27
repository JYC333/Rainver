# Calendar

Calendar owns the Space-local `calendar_events` table and the reusable
`CalendarService`. Its gateway uses the same session and selected Space as
other Space-scoped APIs. The service checks active account and membership
through the Space role lock in the same transaction as storage access.

Personal calendars are accessible to the active owner. A Household calendar
is shared with its active members. Owners, admins, reviewers and members can
create, edit and delete any event in that Household calendar. Guests can read.
The service returns 404 for an unsupported Space type or an inaccessible
calendar or event. Event lookups and mutations always include the selected
Space. The event creator is provenance.

## API

The routes below are relative to `/api/v1`. Select the Space with
`X-Rainver-Space-Id` or the usual session selection.

| Method and path | Input | Result |
| --- | --- | --- |
| GET `/calendar/events` | `start_date`, `end_date`, `time_zone`, optional `limit` and either `offset` or `cursor` | `{ items, next_offset }`. Cursor requests also return `next_cursor`. Defaults to 50 items, up to 200 per page. |
| GET `/calendar/events/{eventId}` | Event ID | Event DTO |
| POST `/calendar/events` | `title`, `schedule`, optional nullable `description` and optional `calendar_scope` | 201 with event and Space IDs in the operation envelope |
| PATCH `/calendar/events/{eventId}` | One or more of `title`, `description`, `schedule` | 200 with event and Space IDs |
| DELETE `/calendar/events/{eventId}` | Event ID | 200 with event and Space IDs |

Writes require `Idempotency-Key` and run as Operation Core commands.
Calendar reads, updates and deletes are available through the session API. Receipts carry IDs and replay in their original Space while the
caller retains write access, including after the event is deleted. A supplied
schedule replaces the whole prior schedule, including when switching between
all-day and timed events. A null description clears it. DELETE removes the
event. GET returns private, non-cacheable responses.

An all-day schedule uses `{ kind: "all_day", start_date, end_date }` with
unshifted `YYYY-MM-DD` calendar dates. A timed schedule uses
`{ kind: "timed", starts_at, ends_at, time_zone }` with offset-bearing ISO
timestamps and an IANA zone for display. Reads return the stored instants in
UTC together with that display zone.

Both event and query intervals are half-open. Adjacent events touching a
range boundary are excluded. All-day events overlap by calendar date.
For timed events, the query defines one absolute interval between the two
local midnights in the query zone. A repeated midnight uses its earliest
occurrence at either boundary, so both occurrences belong to the date that
begins there. A skipped midnight uses PostgreSQL's forward resolution. A
range whose boundaries resolve to the same instant contains no timed events.
The page reads civil dates directly from FullCalendar’s range strings, so a
skipped local date can still display that date’s all-day events. The week view
keeps the selected civil date in the URL while it is in range. Clicking a week
header opens the Day view for the clicked civil date. The date picker navigates
to the chosen civil date, and clicking an all-day cell uses that cell’s civil
date for the event. Today uses the browser’s local date, and timed slots use
local instants.
Events that span a boundary appear in each range they overlap. Results are
ordered by start instant and then event ID, with PostgreSQL's local-midnight
conversion providing the sort key for all-day starts. The web client sends
`cursor=` on the first page and follows `next_cursor` until null. Each page
resumes after the previous start key and event ID, so deleting an earlier
event cannot skip later events. Requests without a cursor keep the offset
response contract. The client follows offsets when reading from older servers.

## Agent creation

`calendar.event.create` is the Calendar action offered to new, directly
instructed conversation Runs with the persisted grant. The Agent uses it on
the current human message's explicit request. If the calendar, schedule or
Household sharing intent is unclear, the Agent asks before calling. Household
creation shares the title, schedule and description with all eligible Household
readers, including guests. Sharing private details requires explicit permission.
The Agent interprets the person's words under these conversation instructions.
The server verifies message authority and the target's sharing scope.

The server takes the Space and the instructing person from the authorized Run.
The call must supply `calendar_scope` as `personal` or `household` to match
that Space. The scope only checks the target type. Open the intended Space
to create there. The session and its current human message must still be
accessible to the instructing person. A scheduled, delegated, continuation or
ungranted Run, an inactive person, a guest writer, or a mismatched Space
cannot create or receive a receipt. A Room must be active and the Agent must
still be available to the person on its roster and in the conversation.
A direct conversation checks its current Agent binding and the person's
Agent content access. The command locks Project audiences, Room and session
before the core pins the actor and Run, then rechecks authority in that
transaction before writing or replaying a receipt.

Agent keys are scoped to the current Run in its Space. Person keys are
scoped to the Space. Household creation and replay refuse Run taint from
another owner's non-shared context or a personal Memory grant. The registered
sensitive-plugin output policy also applies to each invocation.

Agent and page creation use the same CalendarService and operation receipts.
The Agent receives the event and Space IDs. The same gateway reads both
events. For Household events, creator provenance is the instructing person
whose authorization admitted the call. Household creator columns reflect
that person, or the existing fallback if they are no longer an active member.
Event records carry person-level creator provenance. Operation audit retains
the Run and Agent identity.

Reuse / Dependency Check. Agent creation reuses conversation tool grants,
direct-instruction and current-message authorization, the Room execution lock
and access predicates, Run taint, and Operation Core output policy and receipts.
The browser journey reuses the Run tool identity and dispatch boundary, shared
PostgreSQL fixture and Playwright Chromium.

## Personal Assistant reads

`calendar.events.list` and `calendar.events.get` are shared person reads
(`personReads.ts`). The Web personal Assistant calls them through
`personal.account.read` (`kind: "entry"`) with an explicit Space, and the
browser route's function runs as the owner. The list takes only query
values: `start_date`, `end_date`, `time_zone`, `limit` and `cursor` or
`offset`. The get takes only the `eventId` path parameter. Date, zone,
half-open overlap, ordering and paging are the same as the browser's. Each
event is one occurrence because the model has no repeating events.

The owner's Personal Space calendar and the calendar of each Household they
are an active member of reach the model, each under that Space's own model
egress setting, judged live at each read (ADR 0013, 2026-12-06 amendment: no
per-turn disclosure). Each row carries its `calendar_event` pointer. The
owner's Agent read log records it, and the retained context depends on it by
its Space. Closing that egress, or leaving the Household, withholds new reads
(`model_egress_disabled`, `not_space_member`); it also stops the retained
context and withholds the replies written from it. A Household release is
recorded in the egress ledger under the Household with the event pointers
alone, and, while the Household's member notices are on, each active member
who reads that calendar (`calendar/releaseGate.ts`,
`calendarEventReadableSql`: any known role in the Household) is told by a
pointer-only notice; with notices off none is written. A notice read back
shows the event only while the member still reads it — a member who left, or
an event since deleted, shows nothing. A retained context holding an event
deleted since is not continued (`readableCalendarEventIds` in
`deliveredRootsUnreadable`).

A Team Space has no calendar: `CalendarService` refuses it with 404 before any
`calendar_events` row is queried. The model gets that 404 only when the
request passes the request schema, the person is still an active member of
the Team and the Team's model egress is open. Only a parameter error the
request schema finds before the Team check is refused with 422 — a malformed
range, zone, `limit` or `eventId`, or `cursor` combined with a non-zero
`offset` — and that refusal passes the same Team gate. A `cursor` the schema
accepts is decoded only after the Team check, so on a Team it gets the 404
even when it cannot be decoded (on the Personal Space an undecodable `cursor`
is a 422). Otherwise the read is withheld with the gate's reason
(`not_space_member`, `model_egress_disabled`). No Team events reach the model
either way, and no egress record or member notice is written for them.

The model reads a bounded page of `limit` events (1–200, default 50). An
empty `cursor` asks for the first keyset page, and the model continues only
with the `next_cursor` that page returned. Without `cursor`, the browser's
`offset` paging still applies and returns `next_offset`. A request cannot
combine `cursor` with a non-zero `offset`. Oversized results are withheld
under the usual size rule. The card re-reads the range as the owner sees it
now, beside the receipt's counts. Coverage is in
`server/test/personReadsDb.suite.ts` ("the person's calendar for the personal
Assistant").

## Implementation

- Contracts and operation schemas live in `packages/protocol/src/calendar.ts`.
- The service and gateway adapters live in `server/src/modules/calendar/`.
- Drizzle authors the schedule shape and overlap indexes in
  `server/src/db/schema/calendar.ts`.

Reuse / Dependency Check. The module reuses session Space resolution, the
Space membership role lock, the Operation Core gateway and receipts, Zod
validation, PostgreSQL date and time-zone conversion, and the shared test
database. A dedicated date-time dependency is unnecessary for the current
absolute instants and PostgreSQL date-boundary contract.

## Web calendar

Other surfaces link to a day with `/spaces/:spaceId/calendar?date=YYYY-MM-DD`
only where the Calendar navigation entry is offered (`calendarSpaceAvailable`).
The PhD Overview does this from its seven-day agenda.

The signed-in time-grid views also request `GET /calendar/application-tasks`.
The projection checks Calendar access, plugin enablement, active Project
binding and the Task's content permissions. An eligible application Task
appears once at its canonical due date and opens that Task when selected.
The Household creator view groups Calendar events. Waiting and independent
application events stay on the plugin agenda.

Writers see a dismissible tip explaining that an Agent in the current Space can
add events directly. Dismissal is remembered per user in the current browser.

`/calendar` shows the person's Personal and Household calendars together. A Team
Space has none and is not offered. Each calendar is read, paged and written on its
own; entries name their Space, one that cannot be read is named while the others
stay, and a new event asks which calendar it goes to.

The built-in Calendar module opens at `/spaces/:spaceId/calendar` from the
desktop rail and mobile More in the person’s own Personal Space or a Household
Space. The mobile shortcut editor can pin Calendar in a supported Space.
Calendar uses a valid `view` query parameter as its initial view. Otherwise,
it starts in TimeGrid day at viewport widths up to 639 CSS pixels and in
TimeGrid week at wider widths. The week scrolls horizontally at narrow widths.
The date picker, period navigation
and editor are shared across views. Reads paginate through the selected
Space's visible range. After a write succeeds, the page rereads that range
from the gateway. Reloading the browser keeps the date and view from the URL and reads the
calendar from the gateway. If the event list, member list, or a write is
denied, the page clears its events, member columns and open editor. Reload
checks current membership and fetches fresh data. An edit or delete returning
404 triggers a fresh event read and authorized Space reads before restoring
the calendar and reporting a deleted event. An ordinary event or member list
read error clears displayed events and member columns and closes the editor.
The in-page **Reload** button keeps the current date and view, rereads events
for the range then visible, and also rereads the member list in **By creator**.
Events and member columns return after the required reads succeed. A failed
save can be retried in the editor.

Household calendars offer a one-day view with a column per active member.
Columns use event creator provenance, with a fallback for missing creators
and former members. All entries remain shared with eligible Household readers
regardless of column. The current event model has no assignee, attendee or
per-event audience field. The custom view orders each column's all-day
entries first, then timed entries by start. Simultaneous events have separate
cards. The built-in TimeGrid views display overlapping events side by side.
On a clock rollback, an event spanning the transition occupies two portions
of the repeated hour on the shared wall-clock axis. Their labels give the
original start and end with UTC offsets, and either opens the same event.

In the Personal calendar, drag across time slots or all-day cells in either
TimeGrid view to open the editor with the selected start and end. On touch,
long-press before dragging. Clicking a slot or using New event still opens
the editor with its default duration. The drag selection stays visible while
the editor is open, including after a retryable save error. Closing the editor
clears it. After Save it stays until the calendar refresh shows the saved event.

The editor presents timed values in the browser's local time zone and
retains the stored zone when editing an existing timed event. An edited
minute in a repeated hour prefers that endpoint’s original local offset.
The editor checks that the minute round-trips and that the ending instant
follows the starting instant. Its all-day
last date is inclusive in the form and becomes an exclusive end in the API
payload. Conversion uses the local date of the instant immediately before the
exclusive end, including on dates whose first local time is after midnight.
Guests open read-only details. The gateway enforces Space access and handles
idempotent writes against the same calendar store.

Web reuse / dependency check. The module uses FullCalendar Standard
(React, Core, TimeGrid and Interaction) and its public React custom-view
extension and event slicer. TimeGrid owns conventional calendar layout and
event interaction. The Household view adds only creator grouping. The page
reuses the existing Space membership endpoint, authenticated request and
operation adapters, translations, date picker, and dialog and form controls.
