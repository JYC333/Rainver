# Module: Library

## Status

**IMPLEMENTED** — frontend reading surface lives in
`apps/web/src/modules/library/`. Cross-source delivery is owned by the
`informationDigest` backend module; raw collection and per-source briefing
reads remain in Sources. Document and annotation reads use the shared Reader
API under `/api/v1/reader/*`.

A Reader annotation takes its document's Space and `project_id`, but its
visibility defaults to `private` even on a shared document; its author may widen
it only as far as the document's own visibility (see
[Reader](../architecture/READER.md)). Annotation-derived Evidence then inherits
the annotation's scope and access policy.

## Purpose

Library is the per-user reading home for Sources-derived content inside a
space. It owns the user experience for source item streams, Library-level
digests, and the single-item reader route, while Sources continues to own the
source pipeline, subscription model, data model, and API.

## Owns

- Reading settings contain the primary shared **Reading method** link, scoped to
  the current Space or Project; daily recommendation preferences and Project
  source settings reuse it. Method maintenance opens without an article. The
  Source Reader keeps a secondary result-context shortcut. Reading/Digest cards
  navigate through titles without duplicate Open Reader or method buttons.
  Comparing a candidate asks for an authorized material only at comparison time;
  read, draft and description revision do not require a sample. See
  [Reading methods](../architecture/READING_METHODS.md) for authority and scope.

- Library shell (`/library`): Shell scene sidebar navigation for reading
  sections; defaults to `/library/reading` (the cross-day pending recommendation list). The navigation labels it Reading. All material uses `/library/reading?view=all`; legacy `/library/items` and type filters remain reachable under By type.
  The paged items list uses descending item ID to break ties between equally recent items.
- Personal briefing at the top of personal Reading (`PersonalBriefingPanel`,
  owned by Information Digest's briefing kernel): collapsed to status and
  overview so the list stays within reach; not shown in a Project's Reading.
- Per-user item stream (`/library/items`): source-scanned items from sources
  the current user follows, items those sources delivered while the user
  followed them (historical eligibility, below), plus manually saved
  unconnected URLs created by the current user. A personal URL save is
  deduplicated per owner (`uq_source_items_active_*_personal` include
  `owner_user_id`): saving the same URL again returns the saver's own item,
  and another member's private save never blocks or reveals anything; a
  Project save is unique per Project and answers a conflict on an item the
  saver cannot read with 409 and no detail. What a person did with an item is
  theirs alone, in `source_item_user_states`: `read_status` (unread without a
  row), `read_origin`, and **Set aside** as `progress_json.reading_dismissed`.
  Its `library_status` is retired: nothing reads or writes it, and a later
  release drops the column.
- Reading eligibility after leaving a source. Every period in which a person
  received a channel is a row of `source_channel_subscription_windows`
  (`subscribed_at`, closed by `unsubscribed_at`), opened and closed by each
  subscription transition (`sources/channels/subscriptionWindows.ts`); leaving
  and rejoining adds a period and never overwrites an earlier one. Leaving
  (`POST /api/v1/sources/channels/:channelId/subscription {status:"muted"}`,
  the Sources page "Sources you follow" list) stops new items and digest
  delivery; items first seen inside a closed period stay readable in Library,
  the Reader (items, snapshots, Project annotation lists), Evidence and
  Source-derived artifacts (`source_reader_document`, `source_raw_snapshot`:
  get, list and export), through one gate in `sources/sourceItemAccess.ts`.
  Both a live subscription and a closed period hold only while the
  connection still admits the reader: archiving or deleting the connection,
  archiving its channel, or narrowing its visibility/grants past them ends
  both. Already-downloaded offline copies are outside this. A person's own
  retained copy of a public original in the Information Library is a separate,
  owner-only record that survives these losses (see
  [Information Library](information-center.md#information-library)). A single
  document (the Reader, a Source-derived artifact and its export) follows the
  connection's consent (`sourceItemDocumentReadableClause`): besides the
  subscriber rules above, the connection owner, a named reader, and a Space
  owner/admin reviewing where `allow_space_admins` is not false may open it.
  The personal Library listing stays narrower: subscriptions only.
- Today's reading counts (`pending_reading_items`, `new_items_today` in the
  home summary) are the viewer's own: items readable to them through the
  Library gate without Space-admin oversight, unread and not set aside by
  them. Another member's reading or private items never change them.
- Interest evidence. A read counts toward the private interest profile only
  when the reader reached it themselves (`read_origin = 'library'`; an open
  from the digest's serendipity section is recorded `serendipity` and never
  counts, per B54). Marking an item discussed upgrades an existing
  serendipity/project origin to library; setting one aside assigns no origin.
  Interest evidence also requires that the source is one they currently follow or own
  (`sourceItemProfileEvidenceClause`). Leaving a source rebuilds the profile's
  automatic facts (observations and candidate counts) on the next pass;
  topics the owner accepted or created, and dismissed candidates, stay.
- Item type views under **By type** in the Reading sidebar:
  - `/library/items/articles`
  - `/library/items/emails`
  - `/library/items/videos`
  - `/library/items/podcasts`
  - `/library/items/pdfs`
  These are soft read-time filters over source metadata, URL/domain hints, and
  MIME/content-type hints. They are not source import requirements and do not
  create hard schema categories. The lists are searched, and narrowed to one
  Source. A row opens the item and its address, and
  [deletes what the person added](#deleting-what-a-person-added).
- Reading recommendations (`/library/digests`): one deterministic cross-source
  selection per reader and complete day of the digest's configured timezone
  (see [information digest](information-digest.md#days-history-and-backfill))
  from subscribed channels with
  `digest_enabled=true`. Before selection, the automatic deterministic fact
  layer accounts for newly annotated items using this reader's private state. The
  cold branch ranks by recency plus source-diversity fairness; warming/warm
  profiles add explicit topic-match scores. Every persisted slot records its
  quota key, matched topic, component scores, and rationale.
  The private profile card lets the owner accept/dismiss recurring-phrase
  suggestions, directly create/edit/archive topics, configure maturity,
  ranking, decay, cooldown and probe parameters, apply optional idempotent
  starter packs, or explicitly queue a bounded annotation backfill. None is a
  prerequisite for cold-start delivery.
  A second, separately budgeted "Outside your usual view" section draws the
  configured number of items from the owner-private serendipity standby pool. Its first quota is
  reserved for a genuinely distant domain when one is available; remaining
  capacity prefers adjacent domains, with depth/genre inversion and a visible
  explanation. It never reads or writes implicit feedback into the interest
  profile.
  Each delivered serendipity item offers exactly one explicit response:
  Interesting (default 7-day cooldown), Neutral (default 30-day cooldown), or Never this
  direction again (permanent owner blocklist). Active cooldowns affect both
  standby delivery and weekly probe rotation. The permanent block also closes
  still-pending system Source recommendations for that direction, but never
  changes an accepted subscription.
  Annotation v2 also carries an objective normalized stance target and
  conclusion direction. When standby material contains the opposite direction
  on a target the reader has actually read, the remaining non-distant slot
  prefers it and explains the opposition; absent a real match, ordinary
  adjacent/exploration selection continues.
  Any personal digest item can be filed one-way into an active Project Corpus;
  the existing Project writer gate remains authoritative and the digest sends
  only the source-item reference plus provenance metadata for that action.
- Per-source run briefings remain below the daily selection and at
  `/library/digests/:connectionId/:date`; they are diagnostics/history for one
  processing rule, not the cross-source aggregation unit.
- Project digest snapshot (`GET /api/v1/spaces/:spaceId/projects/:projectId/information-digests`):
  one shared snapshot per Project/day from Source items entering the Project
  Corpus that day. The web Project surface no longer renders it:
  `/projects/:projectId/digest` and `/projects/:projectId/sources?tab=digest`
  redirect to the Project Reading Overview, keeping the date (see
  [Project Reading four views](#project-reading-four-views-r5)). The snapshot uses
  Project triage/confidence rather than personal interests and has no
  serendipity quota. Each member's rendering joins their own
  `source_item_user_states`; private reading state is never copied into the
  shared digest.
  Item-level team reading counts render only at 3 or more active-member
  readers. If a Project has at least 3 active members, its digest may also list
  Project Corpus domains with zero active-member reads as anonymous team blind
  spots. Below that cohort threshold neither counts nor blind spots are
  returned.
- The personal digest page shows the stored day as that calendar date beside its
  timezone (`Intl`, the reader's UI language only formats it), step to the
  previous or next day up to the latest complete one, and say whether the
  snapshot was scheduled or a backfill. An existing snapshot with no items
  still shows its generation provenance and indicates there are no new items
  for the displayed edition. A day with no snapshot shows the server's
  explanation and, for a complete day the reader may write, a "Backfill this
  day" action; viewing never generates. Stepping to another day keeps the page
  frame: the navigation moves to the day asked for at once, the earlier day
  stays dimmed and inert under a status line naming both days (backfill not
  offered), and it is replaced when the day lands. A read failure clears the
  edition body and shows an alert with the error and a Retry action. The alert
  names the date when known, and the day selector can appear once the page has
  a date and timezone from an earlier read or the parallel latest-day lookup.
  A successful read supplies either the existing edition (which can have no
  items) or the missing-day state.
  Retry uses the page's Refresh action. It reads the selected day again (or
  the latest complete day when no date is selected), checks the latest complete
  day for forward navigation when a date is selected, and also reloads the
  current Source briefings page, interest profile and active Project list.
  The edition can show its result or error while those other reads are still
  pending. Kept content is dropped on a scope change or logout.
  `/library/digests` also shows the
  reader's own Source annotation failure episodes (`AnnotationRecoveryNotice`):
  a relative and absolute next-retry time only while an automatic retry is
  scheduled, the waiting condition otherwise, and "Retry now".
- A saved PDF opens as its original in the shared
  [PDF viewer](../architecture/READER.md#pdf-originals)
  (`useSourceOriginal.ts`), also in Project reading, with
  [marks, areas, bookmarks, a note and the person's place](../architecture/READER.md#marks-comments-and-place-in-the-pages) once it is a
  stored file. `?pdf=<snapshot>&annotation=<id>` opens it at an annotation. **Text version** shows the
  extracted body when there is one, **Other text version** an earlier or an
  Agent's text; **Extract text** asks for it. A PDF address
  not saved yet offers **Save and read PDF**. Files that are no PDF are not taken into Reading. An item added from a
  [file](files.md#projects-and-other-places) has no address: it opens the same way, keeps
  its text requests, and saving or fetching it again is refused. When its file is removed the
  item goes with it, and comes back with its annotations.
- Source Reader version history lists retained extracted snapshots and opens an
  old body read-only in the same route via `?version=…`, with a return to the
  latest body. Current annotations and processing actions stay on the latest
  version. Snapshot access is checked independently, not inferred from the
  parent item. See [Reader](../architecture/READER.md#retained-source-reading-versions).
- Single-item reader routes:
  - `/library/items/:itemId`
  - `/library/digests/:connectionId/:date/items/:itemId`

## Does Not Own

- Source connection configuration, scan schedules, or post-processing rules
  (`modules/sources.md`).
- Project-owned source bindings, project source item links, and binding health
  (`architecture/PROJECTS.md`), plus the Project collection query currently
  served at `/sources/project-items`.
- Source recommendation/subscription decisions (`modules/sources.md`).
- Activity Inbox notification lifecycle (`modules/activity-inbox.md`).
- Reader document resolution or annotation storage; Library supplies the
  source-specific wrapper around the shared Reader workspace.

## Flow

```
source_channel_user_subscriptions (subscribed + digest_enabled)
  + source_channel_item_links + source_item_annotations
  + owner-private interest profile when maturity != cold
  -> information_digests + information_digest_items
  -> GET /api/v1/spaces/:spaceId/information-digests/personal  (read-only; missing day → explicit backfill)
  -> /library/digests

weekly information_digest probe
  + code-owned domain gaps + Brave Source connector (configured hard budget; default 3 requests)
  + pending recommendations for existing space-shared Sources
  -> information_digest_serendipity_pool
  -> separate daily serendipity quota (no delivery-time network call)

explicit serendipity response
  -> information_digest_serendipity_feedback (one immutable response/item)
  -> information_digest_serendipity_domain_states (cooldown or manual block)
  -X interest_profiles / interest_topics / interest_profile_* facts

project_corpus_items created today + source_item_annotations
  -> one information_digests Project snapshot
  -> GET /api/v1/spaces/:spaceId/projects/:projectId/information-digests  (no web consumer)

source_channel_user_subscriptions (subscribed + digest_enabled)
  + source_post_processing_runs/artifacts/decisions
  -> GET /api/v1/sources/briefings
  -> /library/digests
  -> /library/digests/:connectionId/:date detail
  -> /library/digests/.../items/:itemId reader

source_channel_user_subscriptions (subscribed + library_enabled)
  + source_items
  + source_item_user_states
  -> GET /api/v1/sources/items
  -> /library/items or /library/items/:type
  -> /library/items/:itemId reader

source item resolver + shared annotations
  -> GET /api/v1/reader/documents/source_item/:itemId
  -> /library/items/:itemId ReaderWorkspace
```

Briefing lists and details require both a current digest subscription and
access to the underlying active source. Retained subscription rows do not
grant access after the source is made private, archived, or removed.
Project-bound runs also require current Project read access. Decision counts
cover readable items, and digest text and previews follow the Artifact body
release gate, which checks the current full-read permissions of input and
retrieved Source items and Evidence for Source post-processing outputs.
Both the briefing and the decision list require a
readable output that verifies the run's generation context before showing
an explanation or context references.

`GET /api/v1/sources/items` is Library-only. Project collection views use
`project_source_item_links` through the Project Sources collection read model and do
not imply that the current user follows the underlying source.

Activity Inbox points into Library through daily aggregate rows with
`activity_records.aggregate_key = source:briefing:<source_channel_id>:<date>`.
Those rows contain only counts and a short preview; full digest and item
content stay in the Library/Sources read model.

Per-source Briefing run summaries require at least one output artifact readable
by the viewer. A proposals-only or mark-only run with no output artifacts has
its summary withheld too: that model narrative is not a public status message.

Source recommendation inbox rows point back to Sources Pending. Reviewing or
archiving the Activity row only clears the notification pointer; Follow,
Dismiss, Mute, Leave and Follow again are stored in
`source_channel_user_subscriptions`.

Project source collection inbox rows point to `/projects/:projectId/sources`.
Reviewing or archiving those Activity rows clears only the notification pointer;
it does not mutate project source bindings or source subscriptions.

## Related Files

- `apps/web/src/modules/library/`
- `apps/web/src/components/reader/`
- `server/src/modules/reader/`
- `server/src/modules/informationDigest/`
- `server/src/modules/sources/postProcessing/`
- `server/migrations/0000_baseline.sql`

## Related Docs

- [information-digest.md](information-digest.md)
- [activity-inbox.md](activity-inbox.md)
- [sources.md](sources.md)

Project fixed-page monitoring changes open the existing Library item Reader.
They are evidence documents containing the previous/current captured body and
references to the two Sources page-version snapshots, not live refetches or new
articles. Their source_uri is intentionally null in the stored change item, so
re-extraction cannot overwrite the historical comparison with a live page.
The monitoring/Digest surface supplies the original page link separately.
Reader and snapshot access still recheck the Source/Project/current audience;
revisiting an old page revision never rewrites its comparison artifact.


The reading-first UI keeps recommendation preferences/annotation recovery and
individual Source processing briefings in separate collapsed sections. Primary
cards show the title, summary, rationale and reading/Project actions rather than
raw rank scores. The edition still belongs to the latest complete day, not an
invented live feed; Source settings owns subscription and collection management.
Opening Reading never activates acquisition or changes source visibility.

The unified reading backend contract is available separately from edition reads:
see [Information Digest — Unified reading projection](information-digest.md#unified-reading-projection).
It supplies cross-day pending/read lists for recommendations and material saved by followed goals, current authorized
Project reasons, personal opt-in and a searchable all-material view. Its item
and material references open the same shared Reader; callers forward
`reader_origin` as the Reader's `origin` query to preserve interest isolation.
The existing edition and per-Source routes retain their scope and history; explicit `?date=` opens that fixed edition, including completed members.

Followed-goal intake is eligible only through server-recorded goal membership
(`source_goal_items`, see [SOURCE_GOALS](../architecture/SOURCE_GOALS.md#goal--sourceitem-membership)),
never item metadata. `GET .../reading?topic=<goalId>&topic_selection=important|all`
restricts the same authorized, grouped list to one followed goal the viewer may
read (personal owner, or a live Project reader in that scope); an invisible topic
is 404. Each item carries `topics` (goal id, the topic's own `project_id` and
bounded `title`, selection status, reason, `judged_by`, `delivery_kind` —
baseline, new publication, evidenced change or unknown freshness — and the
latest `change_evidence_url`) for the visible goals of all its grouped members,
keeping the strongest selection.
`important` lists only topic-judged selections; `all` means every material the
goal actually collected, not complete coverage. Topic and selection belong to the
cursor scope, and topic visibility is part of the page fingerprint.

## Unified reading UI

`ReadingWorkspace` (My reading, `/library/reading`) and Project Reading's
Original materials tab (`ProjectMaterials` in `/projects/:projectId/sources`)
consume the typed `informationDigestsApi.reading` contract through `useReading`.
Pending is the default; read and all-material views change the server query, never a local
filter of one fetched page. Cards render all currently authorized contributions,
original rationales, edition date/timezone or first-result label, recommendation
arrival time and separate article time. Material-only rows are explicitly labeled. Successfully saved goal collections enter Pending without requiring a digest or annotation; preview-only results do not. Eligibility is established by the canonical successful collection audit and binding, with existing Source/Project access gates, personal Project opt-in, deduplication, and read/dismiss states preserved. Pausing a goal does not remove its saved reading history.
Summary-only rows do not link into Reader. Full rows forward `reader_origin`,
including project, to the shared Reader. A bounded return destination preserves
reading navigation; legacy day-scoped Reader deep links retain prev/next.

List controls: newest/oldest order is a server query (`sort=oldest` in the URL
and in `readingReturnTo`'s whitelist; `newest` is the default and never
written). `sort=opened` keeps only what the reader has opened (`last_opened_at` of any
copy, theirs alone) and orders by it, returning `opened_at`; Project Materials uses it for
**Recently opened**. Comfortable/compact density is a browser preference
(`rainver:reading-density`, on the logout keep-list). Rows form a list with
↑/↓ (j/k), Home/End and Enter (opens the row's own Reader link). Rows show the
viewer's private reading progress. The list is searched by title, summary and
source. With words in the field, `ReaderSearchResults` stands below it as in a Project's search and in
[My library](information-center.md#information-library): the documents whose extracted text has them (My library's search
with `match=text`), the annotations and Notes that have them, for the Space and
Project of the page, or for each of the person's Spaces, and the way to extract the text of PDFs. A line under
the field says what is searched and that a PDF is found by its text once that is extracted. The Reader's find in this document is another search.

Opening an item keeps two per-tab records in sessionStorage (cleared on
logout; `readingSequence.ts`): the list as the server returned it (ids, keys,
access level, opaque next cursor, query) and where the list was left. Back on
the list within 30 minutes, it reloads up to as many rows as were open (≤150)
and focuses the item. If the restored window has more pages, loading them
continues looking for the item until it is found, the list ends, or the viewer
dismisses the hint. At the end of the list, a missing item is reported as gone.
Changing the list query clears the hint. In the Reader,
`ReadingSequenceNav` offers previous/next in list order, skipping summary-only
rows, with first/last states. A row is named by its item and topic change
(the Reader's `change` parameter): the same item listed as material and again
per update is several rows, and neighbours, the return point and "mark read"
use that row. Past the loaded rows it follows the list's cursor with the same
query for at most 5 pages, skipping pages of summary-only rows; if rows remain
beyond that it says so rather than claiming the end. A reply is kept (in
storage or on screen), navigated on or announced only while the run that
asked is still mounted for that row and session (an owner token per mounted
row, dropped on unmount, so A→B→A cannot revive it), and a
refused cursor (the list changed) keeps the Reader where it is. "Mark read and next" (unread items without a
topic change, which has its own confirmation) calls the canonical reading
state API and moves only after it succeeds. A kept record grants nothing: the
Reader re-checks every document.

`useReading` owns request sequencing, scope resets and page transport only.
Space/Project/view/search are bound to each request and cursor; late responses
are discarded and superseded GET transports are aborted through the existing
RequestOptions.signal/fetch path. Search keeps an editable draft; only explicit
form submission updates the URL and issues the aggregate query. Errors clear displayed content (including stale authorization),
and a 409 offers a fresh first page. Mark read/restore/dismiss call the canonical
state API then re-read the already loaded window from the server. Existing
cards stay mounted and disabled until that authorized replacement is complete,
preserving native scroll anchoring. Each fetch is at most 100 items; larger
windows follow fresh server cursors before publishing atomically. Errors clear
the whole window, including partially fetched replacements. No browser
deduplication, local membership/count inference or second state store is added. Private dismissals can be restored in All material.

Project preferences live in personal Reading's preferences. Per-project controls
read the authenticated user's default-off setting, wait for server confirmation,
and show failed writes without claiming success. They never change monitoring
scope, schedules, Source subscriptions or budgets. The personal preference picker
lists the first 200 active Projects and links to the Projects directory for more.

Daily editions are `/library/digests` (personal) and the Project Reading Overview
(`?tab=overview`, which old `?tab=digest` links redirect to); each uses
explicit scope/date, clears old content on failures and ignores superseded reads
or backfills. Reading state remains dynamic without removing historical members.
The existing interest controls, annotation recovery and per-Source historical
briefing deep links remain available. Source management owns live candidates
and diagnostics; review links target the canonical pending proposals surface.

Home retains its user-level cross-Space work aggregate and adds only a three-item
preview of the pending queues of every Space (`GET /me/reading`). Each entry names its Space,
links into Reading and performs no generation, ranking, aggregation or acquisition.
Summary-only preview entries are plain text rather than inaccessible Reader links.
If the initial request fails, the preview shows an alert with Retry. Retry
repeats only the preview's three-item pending request.
A successful response with zero pending items shows the empty state.
Project candidate/source-management Reader links use the lightweight shared
readingLinks helper with project origin and bounded candidates/settings returns.

### Reading over all Spaces

Outside a Space, `/library/reading` (To read, Read, All material) reads
`GET /me/reading`: favorites, view, search and order, with one cursor holding the
list's snapshot time and a place per Space. If access in one of them changed, also one already read to its
end, the server refuses to go on and the page drops every shown row and reads
again from the start; a lost connection keeps the rows and offers a retry. The
same happens when what the filter takes changed in a Space with shown rows (see
[Information digest](information-digest.md)): a favorite set or removed under
Favorites, an item marked read or unread under Read, one given back to To read.
Opening, reading or setting aside To read items does not, so "Mark read and next"
follows the cursor. The
same material can have the same `key` in two Spaces: the client tells rows apart
by Space and key (`readingRowKey`) for preview, Undo, the way back and the
Reader's sequence. Topic
filters and reading goals belong to one Space and are offered inside one. The
By type lists read `GET /me/lists/source_items`; a chosen source is read in its
own Space. `/library/digests` shows each Space's personal edition of the chosen
day under its name, with one day navigation, and filing an item offers that
Space's Projects only. The Reader opens in the item's Space and returns to the
all-Spaces list it came from; Previous and Next follow that list, leave out rows
of a Space the person is no longer in, and end when the server says it changed.

### Using Reading and finding retained material

1. Open Reading in all Spaces or one. To read spans retained days; completing an
   item removes it from that queue, while Read and its original Daily edition
   retain it. Restore unread returns it to the queue. Private set-aside can be
   undone from All material.
2. Open Reading preferences to include formal recommendations from a
   Project (default off). Each enabled Project contributes its original reasons;
   matching content has one card with all authorized reasons. Disabling a Project
   removes that contribution, retaining your own saves and other contributions.
3. Use All material for associated material that was not selected. Filing a
   personal edition item into a Project uses the existing Corpus-add writer;
   Project All material finds that SourceItem and opens the same retained Reader
   body, without copying it into another document.
4. Daily editions use explicit scope/date, display their original timezone, and
   do not generate on GET. A missing complete personal edition offers an explicit
   backfill only when allowed; its provenance explains retention limits. Initial results
   have no invented edition date. DST and delayed work use the original local
   period/slot, and existing snapshots remain frozen.

Research Reading List and shared Source annotation links also forward project
origin. Their bounded return targets are the research reading-list tab and Source
settings, respectively. Reader names those destinations accurately and preserves
origin when re-extraction reloads the document. Refresh, extraction and Inspector
controls follow the browser English/Chinese locale. The personal preference
picker shows its isolation explanation once.

Daily edition item links also use `readingHref`, preserving the snapshot's exact
scope and `digest_date`: personal `/library/digests?date=YYYY-MM-DD`, Project
`/projects/:projectId/sources?tab=digest&date=YYYY-MM-DD`, which redirects to
the Project Reading Overview for that date. Project context is
explicit because the same SourceItem can be recommended by another Project.
Reader labels either destination Daily editions / 每日版 and returns to that day;
project/serendipity origins and old Source day prev/next are unchanged. Only exact
bounded destinations with valid calendar dates pass `readingReturnTo`; query
extensions, encoded/normalized path tricks and mismatched Projects are rejected.

Project Settings also links to the existing Source management configuration via
`/projects/:id/sources?tab=settings&from=settings`. Its visible arrow-back control
returns to the same Project Settings dialog (`?settings=project`); other entry
paths return to Project reading. Switching management tabs preserves this bounded
origin. The Reading entry remains available; no monitoring form or authority is copied.
With unsaved Name, Description or Current focus edits, the link asks before
leaving: Keep editing preserves the open draft, and only Discard navigates. It
never saves those shared fields itself and is inactive while a save is in flight.

### Reading presentation

Personal and Project reading use the system page gutters and compact icon/title
header, with a theme-colored divider. Reading filters form a separate group from
edition, source-management and review links. Recommendation, candidate and edition
cards use a single-column list, compact titles, shared status badges and neutral
rationale borders. Empty/loading lists reuse EmptyState and Skeleton.

Daily edition feedback and Project filing reuse Button and Select; the Project
daily edition is the Overview composition described under Project Reading four
views. Reading preferences follow
the shared card/form styling, and interest controls use the English/Chinese locale
catalogs. Reader toolbar controls use the shared small icon size and explicit
border tokens; long-form document typography remains specific to Reader.
Reader return navigation uses the shared small ghost Button with a scoped
SpaceLink and font-relative Lucide arrow. The label uses cap-height trimming
with symmetric padding to retain descenders when truncated; the Reader's
existing touch target and keyboard focus treatment still apply.

The Reader canvas fills the available pane; text and media have separate width
limits. Full width / 铺满 is the default; narrower text measures remain selectable. The inspector starts
closed unless the browser has an explicit open preference. See the Reader guide
for shared typography, image sizing and annotation geometry.

The Library Reader wrapper shows a short title in its toolbar only when the
Reader container has room; narrow containers keep the title in the document
lead. Back/sequence navigation and tools wrap as separate groups without
squeezing controls or leaving a sliver of repeated title. It passes the full
title plus source metadata (Agent-provided label, document type/content state,
source host) as the Reader lead above the body. The document loads on its own
and the annotation list through the shared `useReaderAnnotations`: a missing
document, a 403 (no retry offered) and a failed load (retry) are distinct
states; an inaccessible document also drops its unsent comment drafts; an
annotation-list failure keeps the text readable with a local retry. Project
Research reports follow the same contract (see the Reader guide). Reading list links carry the submitted search
`q` in their bounded return path, so Reader returns to the same results.

### First reading material

In personal Reading, an empty To read or All material list with no submitted
search or topic filter shows a guidance card once reading counts load. It offers
“What would you like to keep following?” in EN/ZH, with “You’re caught up” or
“There is material ready to explore” as the main heading when the counts warrant
it. A submitted search with no results shows “No matching material” and a search
hint. The card’s “Follow a topic” link opens the shared topic creation page
with optional Project context; it creates nothing until the topic, frequency and
effort are confirmed once, after which preparation and the first collection run
in the background (see [Topic reading journey](../architecture/SOURCE_GOALS.md#topic-reading-journey-ui)).
Topic pages recover their management state and effective plan on return/refresh.
Collected articles open in Reading with the topic already selected (Project
Reading uses its Original materials tab); the detail does not duplicate the list.

Save an article opens [adding material](#adding-material) at its link. Only what was
added revalidates the Reading list; closing the dialog or unsent setup leaves the
list mounted. Reader, subscriptions and successful SourceItem history remain the
same consumers.

Project Sources/configuration now opens the same goal management list. Historical
monitoring candidates/digests, linked Source display and necessary settings remain
reachable through their existing routes. Compatibility mapping sends no collection
requests and keeps the old scheduler owner until following is confirmed; then
the topic is the Source's only automatic scheduler and a manual Project
monitoring run of that Source is refused. See [SOURCE_GOALS](../architecture/SOURCE_GOALS.md) for transfer and
conservative rollback semantics; engine output is not itself a Library item.

Reading goal setup and management stay under `/library/reading/goals` for
personal Reading, and `/projects/:projectId/sources/goals` inside the Project
layout. Both reuse the Sources-owned goal components and backend API. Return,
creation recovery and stop navigation retain this context; there are no legacy
Sources goal route aliases. Settings and return actions use the shared Button
component rather than standalone underlined action links.

Reading lists this scope's topics (`useScopeTopics`, refreshed while one is
preparing or collecting) in a topic filter beside the views. Choosing a topic
queries the server with `topic` and `topic_selection` (`important` by default,
All as a toggle); the URL keeps `topic`/`topic_selection` with the view, and an
empty filtered list shows a topic-specific empty state rather than first-use
guidance. Cards show each visible topic link (topic title linking to its page,
freshness, judgment, reason and who judged). Reader links from a filtered or
non-default view return to that exact list (`readingHrefReturning`);
`readingReturnTo` accepts only the Reading/Project-reading list with known
`view`/`topic`/`topic_selection` values and topic pages with `selection`, each
key once, canonically encoded. Opening a topic never starts an Agent Run.
Model/mode controls use the common conversation configuration component and only
the selected runtime's advertised choices.

Agent-assisted search links carry `agent_provided_unverified` provenance on Reading
cards and Reader details (EN/ZH). The public Reading/Reader DTO projects only this
status from metadata, not raw Source metadata or content. Metadata-only Agent links
open with an empty body and their original link; no summary or verification is invented.

Following updates are delivered through one clearable Inbox pointer per topic
and person, linking to the corresponding personal/Project topic page. New
material or delivered changes re-surface it; unchanged checks remain silent.
Clearing it does not mark the articles read. Normal background collection and
theme Runs remain execution history rather than Agent Work unread results.

Reading places Following alongside Source management in the same tools row,
with a badge counting confirmed following in the current personal/Project scope
(`follow_state.intent === 'following'`, including background preparation).
Manual-save-only, unconfirmed and paused topics remain in management but do not
inflate the badge. There
is no separate top goal banner. The management page has a scoped Back to reading
link at the top and grouped controls with shared spacing. Goal titles and deletion
confirmation belong in that list and detail; collected material is retained.
The unified adjustment dialog keeps the existing plan conversation and optional
trial tools. Recent checks on the management page use authorized collection
audits; technical Run links stay folded and collection progress is not repeated
in the chat.

Following's Agent collection uses broad relevance discovery rather than the
manual Reading method. Relevant link-only materials can enter Reading without
an original body or deep report; body retrieval and manual investigation stay
separate. Existing Source permissions, spending limits and URL deduplication
still apply. Changing the deep-reading method does not change collection.

### Adding material

Reading and Project reading always show **Add material** (`addMaterial/AddMaterialButton.tsx`):
in the toolbar of My reading; in the sidebar of Project reading, on a phone in its list
level; and in the reading page of a package with its own Project layout. Only a person who can
write the Project sees it there; the page asks that once (`useProjectRight.ts`) for everything on it that
depends on it. The button also says how many files are being added, need
an answer or were not added, on whichever of these pages the person is.

- **Three ways**, one list: files from this device (several, or dropped), a link, and
  what Rainver holds (`HeldFiles.tsx`): one's own files, those of a Project one reads, and
  Agent outputs. The list goes on until it finds a PDF with the wanted name, for at most ten pages at a
  time, and says when there is more to look through. A file of the same Space is shown at another place (`file.add`), one of
  the Personal Space is copied into a Project of another Space, an Artifact is imported.
- **Where and who.** From My reading a file goes to the person's own Reading in their
  Personal Space, private. From a Project it goes to that Project's Reading, shared with it unless the
  person chooses private. The dialog says so, that the files count toward the
  person's own storage, and how much of it is free. My reading takes PDFs only.
  In a Project any other type becomes a private Project document, and its row says so.
- **Before anything is sent**, an empty file, one that is not a PDF where only PDFs go and one
  that does not fit in the free space are refused in the list. The others go on.
- **The batch** (`addMaterial/batch.ts`) belongs to the tab, not to the page. Three files are
  sent at once, each with its progress, retry and cancel. A file that arrived is
  compared with what is there, one after another. If nothing has its content or name it gets
  its place at once. A comparison that fails says nothing: it is asked again, and after five failures in a
  row the file is shown as not added.
- **One step at the end** (`DecideStep.tsx`): when nothing is on its way any more, the person
  answers for all files that are there already or share a name: use the one that is
  there, add an independent file, make it a new version, or leave it out. A new version
  is offered only where they may add one, and for a file that is no PDF only when no place in
  Reading shows the other; the step names the places when it will appear at several. When placing gets
  no answer, the next attempt asks for the same place with the same key. After a refusal the file is compared
  again and the person's answer is proposed as long as it still fits.
- **Titles** begin as the file name and can be changed until the file has its place. A new version keeps the
  title of the place it appears at.
- **A link** to a PDF is imported. Any other page is saved as an article (`source.item.save_url`)
  and its preparation starts; the Reader shows how that goes. When saving it fails, the next attempt saves
  it again and does not fetch the address as a file once more.
- **After a lost connection** a file goes on from what the server holds, at the latest when the
  browser is online again. After a reload the list is there again, from notes kept per
  account without bytes: imports go on by themselves, a file goes on once the
  person chooses the same one again. A tab takes such a file up only with its Web Lock, so two tabs never
  work on the same one. Where the browser has no Web Locks, the list shows it as not added and
  the person starts it again.
- **A file taken back** while its upload begins is cancelled as soon as its id is known. When the answer
  with the id was lost, the same key asks for it.

What a person adds is in All material and not in the list to read. Lists show a PDF's cover.
A PDF in a conversation's attachments has no way into Reading of its own.

### Deleting what a person added

**Delete** (`ItemDeletion.tsx`) is the last action of a row in My reading, a Project's Original
materials and the By type lists. The server says where it stands
([`deletion`](sources.md#deleting-a-persons-own-material)): on a PDF or a page that somebody added by
hand, for who manages it. What a Source delivered has none, because the next scan would bring it back; it
can be set aside.

- **What goes.** A PDF goes to the [recycle bin](files.md#projects-and-other-places) with its
  annotations and can come back for 30 days. One that another place still shows stays there, and the message
  names that place. A saved page has no file and no recycle bin: only **Undo** brings it back. Notes and
  the quotes in them stay.
- **One question comes first.** For an item of a Project it says that everyone there loses it.
- **Undo** stands in the message until it is used or closed, or the person signs out. A failure that may
  pass keeps it, and the next attempt has the same key.
- Afterwards, and after an undo, every reading list on screen is read again. By type goes to its last page
  when the page it showed has nothing left.

### Preparing saved material

`MaterialProcessingPanel` is the reading preparation control of the Reader. It observes Sources' persisted operation and Run, not
a browser-run extraction job. A saved link, repository and new query share the
[Sources material contract](../architecture/SOURCE_MATERIAL_PROCESSING.md).
The Library list opens Reader rather than keeping a second extraction/retry flow.

Material preparation uses shared status badges, buttons and theme tokens. The parent owns outer spacing; goal execution settings
reuse the same picker without nested frames. Material preparation offers Execution
settings for the next reading Run, using existing owned Agent/Profile choices;
without an override it inherits the saved goal or owned default configuration. Queued/working/final updates are
announced through the status region, and failures retain the standard error color.

Saving a link starts its preparation at once, so the Reader's first read sees the
queued operation rather than an idle state. The execution link opens the Run in the saved item’s
Space. If a status check reports that the item is inaccessible,
the panel closes the consent prompt and stops issuing writes for that confirmation.
If preparation fails after the owner allowed a Source's readable content (for
example a missing model-egress permission), the consent dialog closes and the
refusal is shown; nothing is queued. Real-backend acceptance
(`readingBrowserAcceptance.browser.ts`, EN/ZH) covers Read again without an
execution configuration, consent decline and acceptance through the real
proposal, the separate egress refusal, a queued Run with its execution link,
cancellation, and a fixture Agent submission that becomes the Reader body.

### Saving links from a conversation

A person can say "save this link" (optionally "for Project X") to their own
Web personal Assistant. The Agent calls `library.link.save`, an Operation Core
command in `server/src/modules/sources/libraryLinks/saveOperation.ts`; the
human-only `source.item.save_url` stays outside the Agent catalogue. To keep a
PDF itself, the Agent calls `file.import` ([Files](files.md#agents)). Annotations and the note of a
document have [their own actions](../architecture/READER.md#what-an-agent-can-do-with-annotations).

- **Who may use it.** Only the signed-in person's Web personal Assistant
  (`isPersonalAssistantWebRun`: private, Project-less Assistant session in
  their personal Assistant Space) in their own `manual` turn with no
  delegated, scheduled or Agent-instructed ancestor (`libraryLinkReader` in
  `turn.ts`). The tools are granted only to that entry
  (`conversationToolGrantInput`, personal Assistant without Room, Project or
  delegation) and both executors recheck it: Rooms, Project and direct Agent
  conversations, WeChat replies and delegated or scheduled Runs are refused.
  The save also needs a direct instruction whose current message is the
  person's own `user` message (`assertLibraryLinkWriter`), and the `url` (and
  any `title`) must appear in that message (`library_link_not_in_message`,
  `library_title_not_in_message`, 422), so the model cannot fetch a link of
  its own choosing. A written link ends at whitespace, quotes and full-width
  or CJK punctuation (`帮我保存https://example.org/a，跟项目有关` yields
  `https://example.org/a`); trailing sentence punctuation and unbalanced
  closing brackets are dropped. The given link must be that written link or
  the same `URL.href` (query and fragment kept), so a shortened link or another
  target is refused. A Run whose context holds a sensitive plugin read or
  another owner's restricted material is refused with
  `library_link_restricted_context` (409).
- **Where it lands.** The person's own hand-saved personal original in the
  Assistant's Space (`manualLinkClause`: `project_id` and `connection_id`
  NULL, owned and created by them, `created_by: manual_url`), deduplicated per
  owner (`outcome: created | existing`). A new item is `private`; `access:
  space_members` reports only that the person had already shared their own
  item in the app. Other members' items with the same address, and Project
  items, are never claimed, returned or blocked. If the person's personal slot
  for the address is an item of a Source subscription the save is refused
  (`library_link_other_source`, 409); if it is their hand-saved item but no
  longer readable, `library_link_unavailable` (409). Both are final: the
  guidance says not to retry. With the Space's model egress off
  (`sourceVerdict`) the save and any receipt replay are refused
  (`library_link_withheld`, 409).
- **Private Project link.** `project_id` adds a row to
  `source_item_private_project_links` (space, Project, item, user; unique per
  user). It is consulted only with its own `user_id` as the reader
  (`projectMaterialRowsSql(..., privateReader)`): the person's HTTP Reading
  list, Reading state changes and Project favorites show the item under that
  Project as `material_links.kind = private_link`; Agent reads
  (`project.reading.list`), syntheses, audiences and other members never see
  it. A Project the person cannot read in this Space is 404; one they read in
  another Space is refused with `library_project_other_space` (409) and
  nothing is saved or copied. When the person loses the Project, the link is
  no longer named and the personal item stays readable. The tool has no share
  or visibility parameter (strict input, 422); sharing with a Project goes
  only through the app's existing sharing flow. The receipt's `access`
  reports `space_members` only if the person had already shared their own
  item in the app.
- **Locks and receipts.** `lockBeforeActor` locks the named Project's read
  authority before the person and Run. Authorization, execution, receipt
  release and replay read the person's own access without Space-admin
  oversight; a replay is released only to the same person's personal
  Assistant while the item is still theirs and any linked Project is still
  readable.
- **Body.** Unless `fetch_content: false`, a link without a retained body
  (metadata-only or a failed fetch) queues the existing `extract_text` job
  through `itemAction("queue_content")` with its retention/outbound-guard
  rules; a retention refusal is reported as `retention_policy`. A PDF is kept
  as its original without extracted text. The page's
  own title and text are never written back as the title.
- **Status and re-read.** `library.link.status` (legacy read executor,
  `statusTool.ts`) looks up at most five links the person saved by hand
  (`manualLinkClause`, no oversight) by id or URL. Any other item with that
  address or id (a Source subscription's, a Project's, another person's) is
  answered as no match, an empty list, so it neither shows that it exists nor
  hides the person's own link with the same address. It runs only while the
  launch may read (`launchReads`) and releases through the personal model
  channel in one snapshot: the Space's model egress (`sourceVerdict`), then
  each item through its own read as the person alone at summary level with
  its Source lineage, Agent allowance and destination
  (`personalSourceRelease`, gate `own`); any withheld row refuses the whole
  answer (`library_link_withheld`). Delivered items are recorded as the
  Session's model context (`recordModelContextSources`, so a revoked item or
  Space makes a resume stale) and in the Agent read log. It reports the
  conversation's `space_id` (whose Projects alone can be linked),
  `content.status` (`fetching`, `saved`, `failed` with a code such as
  `http_502`, `link_only`) from the item's own fetch jobs only
  (`ITEM_FETCH_JOB_SQL`, which `itemAction` also uses before queueing: a deep
  read, recipe or handler job never shows as fetching, blocks a retry or
  lends its error code), the personal
  `reader_path`, and the readable Projects it is privately linked to with
  their Reader paths (returning to `/projects/:id/sources?tab=materials`). The body is re-read in a later
  conversation through `personal.account.read` entries `sources.items.list`
  and `reader.documents.get`. Projects are found by name with
  `personal.account.read` kind `projects`; the guidance passes one only when
  exactly one match has the `space_id` that `library.link.status` returned,
  asks when several do, and otherwise saves without it or asks — never a copy
  in another Space.

Guidance for Agents lives in `LIBRARY_LINK_POLICY`
(`server/src/modules/systemActions/conversationPolicy.ts`), included only in
the personal work Skill. Tests: `server/test/libraryLinksDb.test.ts` (real
PostgreSQL: Agent path, personal and Project Reading read model, two people
with the same address, link-after-save, lost Project, replay, refused entries
and contexts, failed fetch and re-read, Source-subscription save refusal and status indistinguishable from no match, Space
egress withholding with recorded context and revocation, deep-read job
isolation, and Chinese-text and shortened-link admission).

Reuse / Dependency Check: reuses Operation Core receipts/idempotency/audit,
`createManualUrl`, the extraction job and outbound guard, the Reading
material projection, the Reader path, Project read checks, Run taint gates,
the personal model release (`personalSourceRelease`, `recordModelContextSources`,
`recordAgentDataRead`) and `ORDINARY_EXTRACTION_JOB_SQL` (as `ITEM_FETCH_JOB_SQL`).
The private link needs one new table (migration `0041`), because no existing
association is private to one reader; no new dependency, Job type or approval
mapping.

## Topic change deliveries

Reading may contain both an existing material and separate immutable topic-change
deliveries for it. `ReadingItem.topic_change` and the `change` Reader query carry
the exact delivery identity; `topic_change_id` in the existing Reading state API
confirms or dismisses that change for this viewer only. These rows sort by their
new delivery time and use the same pagination/access reload contract. A repeated
evidence URL does not create a delivery, and confirming an older change leaves a
newer change pending. Material read state, highlights, annotations and body
revision remain intact. A Project's material list opens and confirms the same exact
delivery (`projectReadingHref`). Topic update rows show a localized badge and the cited
evidence through the existing topic summary. Actual SourceItem full-content and
Source/Project consent gates apply to derived evidence; summary-only materials
do not expose change reasons/evidence. Topic material/change totals describe the
viewer's currently visible set, not hidden historical inventory.

Reading, topic updates, daily editions and legacy type lists share `ReadingCard`:
two-line title and summary, quiet metadata and compact topic links, with actions
on the right when the card's own content container is at least 28rem wide,
and a wrapping action row below the text in narrower cards, including desktop
columns. Expanding
“Why this is here” reveals the full summary and original recommendation,
judgment and material associations. Agent-provided/unverified provenance stays
visible. Topic titles use the selected immutable plan's short label; unlabelled
topics awaiting their first prepared plan use a translated neutral label. Following cards show the same plan's
short summary and compact check metadata; analysis settings live in topic detail.
The single-column detail separates summary, collection scope and analysis purpose,
with literal search queries folded. Neither card nor direction renders raw chat.

### Reading list preview and state undo

A Reading container at least 980px wide shows a preview beside its rows. Row
focus/keyboard movement or the Preview action chooses the current list item's
summary, recommendation rationale, topic links and source address. It makes no
parallel document request. The preview reads only the current authorized page,
clears on query/revalidation failure, and offers a Reader link only for `full`
items. Narrow containers retain direct title navigation with no extra step.

A confirmed read/unread state update offers toast Undo through the same Reading
state endpoint, restoring the original state and re-reading the server list.
A write that finishes after a filter change revalidates the current list within
the same session, Space, and Project scope, preserving the number of rows
requested by any pagination or Reader return already in progress.
A failed update offers no success action. The action belongs to its mounted
view generation and session epoch. Leaving the view closes its Undo toasts,
and repeated activation cannot send the same restore twice. A newer
confirmed update to the same row and field supersedes its older Undo. A
permission or missing-item rejection closes the rejected Undo. Changing
filters within the same scope keeps the state controls locked until a pending
write settles. A failed write is reported even if a concurrent page read succeeds.

Reading 个人状态反馈统一覆盖已读和放一边/恢复：确认后提供撤销，
撤销使用原状态及 topic change 身份。所有旧 toast 与当前按钮共享同步写入互斥；
撤销按钮按 Sonner 合同保留到服务端恢复成功，失败/忙时保留重试，亦可手动关闭。


Reader document notes are independent Notes, created only after confirmation and
resolved into the person's Personal Space by the access-owned creation context.
Reader stores a private typed document→Note association, never a second body or
an empty quote annotation. The Notes editor owns content/revisions/sharing. Both
current document and Note access gate each resolution; cross-Space links use the
Note's actual Space. Repeated create reconciles one association and note.

Reading-list article swiping is opt-in and browser-local. Only ordinary top-level
prose recognizes short horizontal touch; tables, code, images, selections and long
presses keep native interaction. Navigation reuses the existing neighbour/cursor
sequence, skips summary-only entries and never writes read state. Session/scope
changes and cancellation invalidate the gesture; buttons remain available.


Reading's main list and Following details use the same `ReadingStatusBadge`.
For an unread material in the latest finished collection of a visible topic,
it replaces the existing unread badge with Just collected / 本次新增; it does
not add a badge or row. Skimmed/read states and independent change deliveries
keep their existing status. Topic-filtered lists use only that topic's arrival
flag; the unfiltered list accepts an arrival from any currently visible topic.
The Reading query derives eligible goals with the same scope/Project read rules
as its topic links before loading latest audits, and retains material plus
collecting-Source authorization. This is not publication age or since-last-visit
state. No read acknowledgement is written by displaying it. See Source Goals'
latest-collection contract for provenance and failure/empty-check semantics.

## Reading method improvement

The Source Reader has a server-authorized **Improve this result** entry to the
existing `/prompts` workspace, beside the **Reading method** link in Reading
settings; cards have neither. The Reader entry verifies the material, Project and
canonical shown artifact, then shows the actual effective
method and recorded result provenance; historical unknowns are not guessed. Only
existing asset maintainers can edit/trial/request activation. The simple workspace
retains the advanced prompt page via a disclosure, without a new top-level nav.
See [Reading methods](../architecture/READING_METHODS.md) for version freezing,
private paired Runs, human judgment, proposals, rollback and verification limits.

The Reading method workspace shows the complete current effective method first,
then description-driven candidate generation using the authorized Space default
chat API, without an Agent or personal CLI configuration. One final Advanced disclosure combines explicit manual
editing, recorded result provenance and the original prompt-management link;
viewing information does not begin editing. Generation only saves a draft: the existing explicit
comparison and human approval path still controls activation. Logs are not inputs.

The final Advanced area also offers authorized API Provider/model overrides and
the real system revision-method workspace. Its own candidates use a fixed prompt-
revision comparison example, not a Reading investigation case; activation remains
proposal-gated and manual editing stays available without an API.

### Reading investigation execution

The Source Reader offers **Execution settings** beside **Read again** / **Read and
prepare**, using the shared Agent execution picker. It selects an existing owned
Agent/Profile and its advertised model/mode for the next Run; native Antigravity
and API-bound OpenCode configurations use the same entry. Selecting no override
keeps the topic/default route. Changes are disabled while processing, and actual
Run execution is shown separately. Preparing from Reader requests the bounded
saved-item investigation, including authorized history search and draft coverage
feedback; it does not change goal collection or method-comparison execution.
See [material processing](../architecture/SOURCE_MATERIAL_PROCESSING.md#saved-item-investigation-and-execution-selection).

### Shared topic material presentation and progress

Reading lists and Project Original materials use `ReadingItemCard` for title navigation,
metadata, topic/recommendation details, private read/set-aside actions and progress.
`ReadingCard` owns the surface and a full-width progress track pinned to the
bottom edge, using the clamped maximum of current/furthest progress; the accessible
percentage remains available. Personal Reading keeps its browser-local density preference and control.
When an owned topic is selected, relevance/site feedback lives within the shared
details area in personal Reading and Project Original materials; it does not introduce another card layout or duplicate Open Reader.
Topic headers expose Adjust following, opening one dialog with Direct edit and
Discuss changes. The former saves a human plan draft; the latter reuses the
existing conversation workbench. Effective direction always comes from the
active version. Applying the exact pending plan still uses Following's original
confirmation contract; editing/discussing/closing never applies it.

### Project Reading R1 storage boundary

New Project Agent reports are independent private analysis snapshots, not article
body replacements. Current-item original annotations/progress are not touched by
report generation. The Reader records API exposes authorized original/analysis
references and legacy classification; existing deep links keep their identities.
Personal Reading/Daily Digest and Research presentation are unchanged, and the
records API itself starts no background spend. The Project four-view consumer and
explicit deep-reading/favorite actions are described below.

## Project favorites and private deep-reading API (R4, UI in R5)

Favorite is an independent boolean on `source_item_user_states`, keyed by the
canonical Space/item/user identity. It is not read status, set-aside, Corpus,
annotation bookmark or a new Following. It does not start acquisition or a Run;
unfavorite does not cancel an investigation or delete any report. It is not
input to Project shared synthesis. Lists filter current full material rights and
canonical Project membership (including collecting Source rights for Following).

Under `/api/v1/spaces/:spaceId/projects/:projectId/reading`:
- POST `/items/:itemId/favorite` `{favorite}`; GET `/favorites?offset=…` (25/page).
- POST `/items/:itemId/deep-reads`: optional owned `agent_id`/`runtime_profile_id`
  together, advertised `session_config`, explicit nullable Following reference,
  or `retry_of`/`rerun_of` (mutually exclusive). No raw original/context/log fields.
- GET `/deep-reads?offset=…` and `/deep-reads/:operationId` return only this user's
  operations, exact frozen original/method/purpose ids, effective time limit and
  report Snapshot/Artifact link when authorized. Offsets stop at10000. Private
  results remain discoverable without a favorite and after leaving the page.
- POST `/deep-reads/:operationId/cancel` is owner-only and uses canonical stop/ACK;
  it does not need withdrawn content access. Retry/rerun use the start endpoint.

Reports open via existing Reader `source_snapshot` and Artifact export contracts,
not a second body endpoint. Read/history do not republish private reports into
Project themes. Deep reads add no notifications, Memory or Research work; their UI
is the Deep readings tab below.
See [material processing](../architecture/SOURCE_MATERIAL_PROCESSING.md#project-private-deep-reading-r4).

## Project Reading four views (R5)

The existing Project `/projects/:projectId/sources` parent now defaults to the
persistent **Overview** from R3. The local tabs are Overview, Original materials,
Following and Deep readings; global navigation and personal Reading are unchanged.
`apps/web/src/modules/projects/reading/` owns these purpose-specific consumers.
Legacy `sources`/`settings`, `raw`/`candidates`, and `materials` links remain
reachable. Legacy `tab=updates` links open Overview. Settings/candidates keep
their old Reader processing entry; the new Project reading surface uses explicit
private deep reading.

Overview and Original materials share one Project topic-list read for topic
sections and filter choices. An HTTP 401, 403 or 404 from the topic-list read
replaces the Project Reading page with an error alert and **Try again**. Other
topic-list failures show the alert alongside the tabs and keep the active view
mounted. **Try again** reloads only the topic list. The active view's own refresh
handles its data read separately.
Following loads its own list through `SourceGoalsList`, scoped to the current
Space and Project. It shows a local loading indicator while the list is pending
and an empty message when a successful read leaves no topics in scope after
filtering out deleted entries. A failed list read shows an inline alert with
**Retry**, which rereads only the Following list in the same scope.
Deep readings does not load the Project topic list.

Overview is a daily edition in the Project's configured digest timezone, with a
visible date navigator, day-local revision selector and permanent **History & archive**
entry. Scheduled and manual analysis share the same publication writer. Round/audit
records supply progress while the body is pending; only successful new analysis
publishes a content version. Empty, no-new and failed checks retain progress without
a version, and yesterday’s body remains in yesterday’s edition. Date views follow
that day’s unfinished work; exact published versions retain their saved check state.

An ordinary Overview date read loads the selected day's composition (Project today
when the URL has no date), including the latest published body if present, the day's
version list, round progress and date-navigation metadata. Project details and the
Project topic list are read separately. Changing dates clears the previous day's
body while the new date loads. A failed edition read shows an inline alert with the
error and **Try again**. A temporary failure on a reread keeps any already loaded
result for the same URL date selection (an explicit date or the default `today`).
The empty-edition message requires a successful read.
**Try again** uses the Overview's **Refresh** handler to reread the same date
selection and Project details. The topic list and **History & archive** have their
own reads.

The day-local version selector lists revisions for the selected date. The
**History & archive** dialog loads a separate Project-wide list on open, paging
through dated edition revisions and published topic analyses that no edition
includes, with up to 20 entries per page.
Each entry opens its exact read-only body without triggering generation.
A list read failure, including on first open, shows an inline error in the
dialog with **Try again** for the same archive page. **No saved history yet**
requires a successful empty page. Opening an archived topic analysis reads its
body separately, with its own inline error and **Try again** for that analysis.
The `tab=digest` route redirects to the normal Overview while retaining its date.
There is no old-data adapter, undated-version mode or automatic date backfill.
There is one date/history surface, not a second daily page.
The version selector lists concrete day-local versions once, marking the newest
as Latest. Reading an older body retains the day's version directory and returning
to Latest retains that edition date. The bounded directory keeps a pinned version
selectable even when it lies beyond the newest20; the archive supplies older pages.
Duplicate legacy monitoring results and configuration Goal lists are removed;
Source management and candidates stay.
Paused Following / disabled analysis preserve published history; real access withdrawal
still withholds content.

Overview reads current/history and exact-version export projections, not current
item bodies. Its single-column reading view shows each topic once, with the original
analysis publication time, a three-line summary excerpt and at most two cited findings.
There is no separate At a glance block or repeated latest-check list. Normal completion
adds no status row; active/failed/partial checks sit beside their own topic, retaining
older authorized content with its real publication date. Topics without a published
analysis expose their actual state and a filtered material link, never an invented report.
The retained report order is unchanged; more than three topics gain a title-only anchor
navigation. Current unanalysed goals follow the published sections; history uses its saved check snapshot and does not append current goals.

Read full analysis enters a single-column focus view in the same Overview tab,
using bounded `analysis` and `analysisVersion` parameters to pin the exact composition.
It reuses BriefingView, frozen purpose and exact-original links. The overview stays
mounted but hidden, and returning (including browser Back) restores its entry focus
and both the Project/Shell scroll positions within that mounted scope. No saved text or
position is persisted. A report read refusal clears its content and revalidates the
Overview; existing request abort/session guards still apply. Reader returns accept
these paired parameters only on the same Project Overview, with canonical bounded
values and no arbitrary redirects. Switching a Reading tab clears focus parameters.
No cross-theme conclusion is generated. Retrying composition is an explicit writer-gated
request to the existing composition Job; it does not rerun topic models. Historical
versions are read-only and currently withheld sections contain no derived text.

Overview excerpts and complete reports share `BriefingCitations`: source references
show the authorized material title within a bounded width plus its existing source
number, rather than an opaque S-key and repeated external-link icon. The title is
visually ellipsized, never rewritten or inferred from a domain. Known S/C tokens
inside prose resolve through the same authorized maps; accompanying structured refs
are deduplicated. Citation groups initially show two sources, with an explicit
expansion for the remainder. The full numbered source directory stays readable.
Hover or keyboard focus opens a source card with full title, a four-line
source-text preview when available, domain/change metadata and unverified status.
Inline citation text is a real link: mouse click, touch tap and keyboard Enter
navigate directly, preserving native new-tab and copy-link behavior. Opening a
preview must not consume link activation. The card title and preview are also one direct exact-original/context link; no separate
Read source action repeats it. Unknown
inline tokens remain literal and absent references expose no invented card or link.
Reuse / Dependency Check: shared theme-token Popover content wraps the already
installed Radix Popover (also used for runtime quota details); focus, portals,
collision handling and dismissal stay with Radix. No new dependency, model-generated
label or data write is introduced. The optional evidence `excerpt` is bounded by
the shared protocol and projected by the briefing reader under its existing gates.

Original materials reuse `useReading` and `ReadingItemCard`. Topic/read/favorite
filters are server-paged; favorites are private, require full access, and never
start collection or analysis. The Project feed requests 30 items on the first
page, newest first, and defaults to all read states. The first read and filter
changes start without a cursor. The feed shows **Loading versions…** during a
read and shows **No authorized materials match these filters.** when the
completed page is empty. A failed first read shows the error with **Try again**,
which requests the first page again.

**Load more** appears when the server returns a next cursor and is disabled
while loading. It uses that cursor to append a page. A transient next-page
failure (network `TypeError` or HTTP 5xx) shows an error and keeps the loaded
rows and cursor. **Try again** and **Load more** can retry that cursor. A
non-transient paging failure, such as a stale cursor, clears the page and
cursor. **Try again** then starts at the first page.

Manual **Refresh** starts without a cursor and re-reads the active filter's
window, targeting at least 30 rows and covering any larger loaded, in-flight,
or retryable failed window. It follows fresh server cursors as needed and
replaces the window when the read succeeds. In ordinary feed use, the existing
rows remain visible during the refresh and are cleared if it fails.
**Try again** after a transient refresh failure rebuilds the same-sized window
from the start.

Pending writes revalidate the active materials
filter after they succeed. Favorite controls wait for that refresh. A rejected
favorite write hides the affected material while the list is checked again.
Other readable rows stay available during the check and a transient read
failure. An explicit refusal from the list read clears the list. Feedback
refreshes the current window, including in-flight recovery, and retains the
loaded rows through transient read failures. Loading more first retries the
failed window before it can use the next cursor. Reader favorite
controls wait for a successful status read after a write or read failure. Title links preserve the
materials filters on return and ask Reader to resolve the deterministic
original (`original=1`). A PDF the item is now opens by itself, with or without
text, never an earlier version's text or an Agent's reading over it; **Read latest
original** follows the same rule, while a named version and a report's own original
stay exact. One read of the current original decides both what opens and what is shown:
if it fails, Reader says so and offers a retry, and shows no saved text in its place.
The same holds while a PDF is still being fetched: once watching for it fails, the
saved text gives way to that error until a read succeeds. A PDF already shown stays.
For anything else, when that artifact is still current, the normal item document identity
preserves its annotations/progress; otherwise Reader uses the exact original snapshot.
Unknown/legacy saved documents retain their real identity and provenance warning.

Deep readings lists the requester's R4 operations independently of favorites,
up to 25 per page. The URL's `ops_offset` accepts offsets from 0 through 10000
and defaults to 0 when absent or invalid. Next uses the response's `next_offset`
when present. Previous subtracts 25 down to 0. The pagination controls omit
`ops_offset` when going to offset 0. Opening or returning to the tab and changing
pages issue a list GET. Each list read shows **Loading versions…** while
pending. A successful empty response shows **No private deep readings yet** on
the first page, or **No deep readings on this page** with **Back to first page**
at a nonzero offset. Any failed list read shows an error with **Try again**.
**Try again** and **Refresh** repeat the list GET at the current offset without
changing the URL. While the tab is active and the loaded page contains an active
operation, polling refreshes that page with a GET after a five-second wait once
the current read has settled. Leaving does not cancel.
Start, bounded retry/rerun and cancel are explicit. A failed submission
can be retried with the current dialog choices. A Following conflict reloads
the available purposes and requires a new selection after they load. Other
conflicts preserve the current purpose selection. If a historical operation
uses an unavailable purpose, the dialog can switch to a new request with an
explicit choice of current purpose. Third-generation records offer a new
request directly. Reused inputs produce a notice that clears when the inputs
change. For an unlisted
frozen purpose in a truncated list, the server validates the exact reference
when the user retries. If the material no longer belongs to that purpose,
the dialog blocks that retry and offers a new request. A permission refusal
or changed frozen inputs switches the history entry to a new request. A
missing-material response hides the old history card until a fresh read
confirms what may be shown. A cancellation error is shown alongside any list read error.
A Following conflict also offers an explicit check of the exact historical
purpose before restoring retry, independent of the capped choice list. The
retry dialog shows the verified purpose even when that list omits it.

Reader version history offers backward paging after a failed read and uses
the verified snapshot record to label an
item outside the current page and link to its exact original, even when the
history list is temporarily unavailable. Failed versions leave
earlier successful reports reachable. Nullable Following selection carries the exact
Goal/version/collecting connection; Advanced reuses AgentExecutionPicker, including
advertised model/mode. Reader switches exact original/analysis versions with
paged records, no annotation/progress migration across bodies. Reader returns
preserve the bounded Project tab/filter/composition/operation-page context.

Scope/user/page keys, request abort and session epochs reject late A→B→A responses.
401/403/404 clear derived content; ordinary network errors retain authorized history.
After Project access is withdrawn, only previously visible active operation ids
are retained on that mounted page for owner cancellation, without titles or body.
The cancellation notice does not claim terminal ACK; fresh status requires access.
After a cancellation returns 404, the history row or its anonymous fallback offers a read-only availability check.
The check verifies the current actor, exact operation ownership and cancellation policy.
An allowed result restores the button without submitting a cancellation.
Logout clears these handles too. No API or control grants extra Source/Project authority.

For an exact Project analysis Reader, the records endpoint accepts a bounded
`snapshot_id` filter (offset must be0) under the identical Project/item/full
dependency gate. The Reader validates this before showing the version. Its
“original used for this report” action uses that immutable record's original id,
not the latest author's version. Latest original is labelled separately. Legacy
settings/candidates/daily-division returns retain their old Source Reader scope,
including editions containing an item from another permitted Source Project.
Private operation cards show the frozen purpose label from the immutable Goal
version, never a newly renamed live Goal; withdrawn labels are null.

Composition retry controls use the existing canonical Project GET
`current_user_can_write` capability; unknown/failed capability reads hide the
control, and historical compositions remain read-only. A rejected write is an
independent operation error and triggers a new composition GET. Only the read's
own 401/403/404 removes the last read; it is never converted into a false empty
composition. Refresh clears this operation error and reloads read/capability.
Other private action denial semantics are unchanged.


Project Reading acceptance evidence and the explicit synthetic/real-model boundary
are maintained in [Project Reading acceptance](../../docs/PROJECT_READING_ACCEPTANCE.md).
The long-content browser fixture exercises persistent three-topic sections, full-analysis focus and exact
original Reader links; it does not grade model quality or enable a runtime feature.

Topic full-analysis Evidence lists the article title, domain, delivery status and
the surface's authorized structured topic short title, replacing the stored lens
label for display. Other multi-scope briefings retain their lens labels. Frozen
evidence is not rewritten to achieve this presentation. New Following lens labels in Project, personal and topic
briefings read the structured title of the active (or current) goal version;
a frozen topic run uses its exact version. Missing titles use a neutral Following
label, never the raw intent or mutable compatibility title.
