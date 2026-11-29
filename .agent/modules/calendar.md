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
| GET `/calendar/events` | `start_date`, `end_date`, `time_zone`, optional `limit` and `offset` | `{ items, next_offset }`. Defaults to 50 items, up to 200 per page. |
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
Events that span a boundary appear in each range they overlap. Results are
ordered by start instant and then event ID, with PostgreSQL's local-midnight
conversion providing the sort key for all-day starts.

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

Writers see a dismissible tip explaining that an Agent in the current Space can
add events directly. Dismissal is remembered per user in the current browser.

The built-in Calendar module opens at `/spaces/:spaceId/calendar` from the
desktop rail and the mobile More menu for Personal and Household Spaces.
Desktop starts with a TimeGrid week. Phones start with a TimeGrid day and can
switch to a horizontally scrollable week. The date picker, period navigation
and editor are shared across views. Reads paginate through the selected
Space's visible range. After a write succeeds, the page rereads that range
from the gateway. Reloading the browser keeps the date and view from the URL and reads the
calendar from the gateway. If the event list, member list, or a write is
denied, the page clears its events, member columns and open editor. Reload
checks current membership and fetches fresh data. An edit or delete returning
404 triggers a fresh event read and authorized Space reads before restoring
the calendar and reporting a deleted event. Ordinary read errors offer
Reload, and a failed save can be retried in the editor.

Household calendars offer a one-day view with a column per active member.
Columns use event creator provenance, with a fallback for missing creators
and former members. All entries remain shared with eligible Household readers
regardless of column. The current event model has no assignee, attendee or
per-event audience field. The custom view orders each column's all-day
entries first, then timed entries by start. Simultaneous events have separate
cards. The built-in TimeGrid views display overlapping events side by side.

In the Personal calendar, drag across time slots or all-day cells in either
TimeGrid view to open the editor with the selected start and end. On touch,
long-press before dragging. Clicking a slot or using New event still opens
the editor with its default duration. The drag selection stays visible while
the editor is open, including after a retryable save error. Closing the editor
clears it. After Save it stays until the calendar refresh shows the saved event.

The editor presents timed values in the browser's local time zone and
retains the stored zone when editing an existing timed event. Its all-day
last date is inclusive in the form and becomes an exclusive end in the API
payload. A timed event ending at local midnight excludes the following day
when converted to all-day. Guests open read-only details. The gateway enforces Space access
and handles idempotent writes against the same calendar store.

Web reuse / dependency check. The module uses FullCalendar Standard
(React, Core, TimeGrid and Interaction) and its public React custom-view
extension and event slicer. TimeGrid owns conventional calendar layout and
event interaction. The Household view adds only creator grouping. The page
reuses the existing Space membership endpoint, authenticated request and
operation adapters, translations, date picker, and dialog and form controls.
