# Module: Information Center

The migration numbers `0046` and `0060`–`0066` below identify the original
steps of `0025_information_notes_and_automation.sql`.

## Status

**PARTIAL (phase one)** — the person-scoped reads, topic relations, same-Space
Project supply, the personal `/information` page and the Web personal
Assistant's read, follow and relation tools are implemented. Cross-Space
supply, per-item model-egress grants and retiring the old manual Sources
configuration entry are not (see "Not yet covered").

- Backend: `server/src/modules/informationCenter/` (`readModel.ts` reads,
  `repository.ts` relations and supply, `operations.ts` commands, `routes.ts`).
- Result copies and the item list share the row predicates in
  `resultCopies.ts`. Alert and feedback commands use the same live topic,
  Source and item checks on their own transaction.
- Assistant tools: `assistantRead.ts`, `followProposal.ts`,
  `assistantRelations.ts` in the same directory.
- Protocol: `packages/protocol/src/informationCenter.ts`,
  `packages/protocol/src/informationAssistant.ts` (Assistant tool contracts).
- Schema: `server/src/db/schema/informationCenter.ts`, migration
  `0046_information_center`; Information Library `informationLibrary.ts`,
  migration `0060_information_library`.
- Information Library: `server/src/modules/informationCenter/library/`
  (`intake.ts`, `read.ts`, `operations.ts`, `diff.ts`), protocol
  `packages/protocol/src/informationLibrary.ts`, Web `LibraryPanel.tsx`.
- Frontend: `apps/web/src/modules/information_center/` (registry id
  `information_center`, route `/information`, Global Rail item `information`),
  client `apps/web/src/api/informationCenter.ts`.

## Purpose

One personal place, separate from the Knowledge base, for what a person
follows and what those follows collected across every Space and Project they
can read. It is a projection over existing machinery, not a second collector:

- A follow **is** a Source Goal (`source_goals`, see
  [SOURCE_GOALS](../architecture/SOURCE_GOALS.md)). Creation, Source choice,
  first collection, scheduling, pause/resume, budgets and failure states stay
  in Sources/Source Goals and their Reading pages; `monitoring.status.list` and
  `schedule.set_status` / `schedule.run_now` already let the Assistant inspect,
  pause, resume and run them.
- Results are `source_goal_items` pointers to `source_items`. The read merges
  the same canonical URL across topics and Spaces into one item and keeps every
  copy as provenance (Space, topic, Project, Source, collection time, reader
  path). Nothing is copied across Spaces.
- Reading opens the existing Reader (`reader_path`); notes are made there only
  when the person asks. Reading, filtering and recommendations never write
  `space_objects`, the Knowledge base or reading state.

## Reads (`GET /api/v1/me/information-center/*`)

All resolve only the session person (`resolvePerson`), ignore the browsed
Space, answer `Cache-Control: no-store`, and read each active-membership Space
through its own gates. A Space that fails is listed in `unavailable_spaces`
(results unknown, not empty).

| Path | Returns |
| --- | --- |
| `follows` | Every follow the person can read (`SourceGoalService.list` per Space; `space_id`, and `project_id` with it, restrict the read on the server): Space, Project, manager (you/other), scope, status, Sources and their health (a Source is named only while the person reads it themselves, `readableSourceSql`; another member's private Source of a shared Project topic is listed unnamed for its health, and the Alerts dialog offers only named Sources), interval, budget, planning usage, `follow_state.results` (`last_outcome` distinguishes `failed`/`partial` from `no_new`), next check, active relations and the person's supplies. |
| `items` | `view=recommended` (default: judged important or new/changed publication, each with a reason) or `all`; filters `space_id`, `project_id`, `goal_id` (also gathers topics merged into it), `source_connection_id`; `limit` ≤ 100 per page and `cursor` = the previous page's `next_cursor` (`truncated` is true while another page exists; the cursor is checked field by field — integer score, a real calendar timestamp, a bounded key — and carries the fingerprint of the view and filters it was issued for, so an altered or foreign cursor is `422 information_cursor_invalid`, never a 500); `key` reads that one result through the same gates (a detail opened by link, whatever page or view the list shows). Each item carries `external_model_allowed` from its Sources' egress consent, `read_path` (a copy the viewer reads in full, their own topics first, else null: no Read button) and `ranking` (`score`, `factors`). |
| `sources` | **All Sources** (`sourcesRead.ts`): every Source connection the person reads, used or not (active, paused, archived, failing; Agent-search drafts excluded), with Space, Project or personal scope, owner (you/other), state, problem (`kind`, stable `code`, who resolves it, in-app `repair_path`), stats (readable items, channels, last collection, last good check, failures, next check), the follows that use or chose it with their health and Source choice (each with its own `project_id`, from which its topic link is built, and `collector`: `channel` for a Source monitor's own topic, which has no plan binding and reads its state — scanning, error, next check — from its Channel's scans and tick; a follow that only chose the Source is listed only within its scope, the topic owner's Source in the same Project or personal), the change history (≤ 20, with `can_undo`), duplicates (same provider and address/query in that Space) and `manage_path` (owner or Space owner/admin only). `account` (`connected`/`none`) is set only for the Source's owner. Scope is applied in SQL before paging (`InformationSourceQuerySchema`): `space_id` + `project_id` lists only that Project's Sources after the person's own Project read (`information_source_scope_unavailable` otherwise; `project_id` without `space_id` is 422), `source_connection_id` reads one Source (the in-place detail), so no other private Source is fetched to be filtered in the browser. Pages walk Spaces by id, then name and id, by keyset: `limit` ≤ `INFORMATION_SOURCE_LIMIT` (500), `next_cursor` (and `truncated`) while more exist (`information_source_cursor_invalid` for an altered cursor); `counts` describe the page. |
| `library/search` | See Information Library: `GET /me/information-library/search`. |
| `relations` | Relation history, including revoked rows, for topics still readable. |
| `similar?q=` | Duplicate check: up to five readable topics whose title/summary overlap the request (Latin words and CJK bigrams, Dice ≥ 0.3). |

A `space_id` the person is not an active member of, or a `project_id` they
cannot read, is `404 information_scope_unavailable` for `follows` and `items`
(`readModel.ts` `assertInformationScope`); `project_id` without `space_id` is
422 (the page sends a chosen Project with its Space, and an older link naming
only the Project waits for the follows read to supply it). A result's key is
its address (`url:`), or `urlh:` + MD5 for an address over 1000 bytes
(`keys.ts`), so keys, detail links and cursors stay bounded. A Project scope is applied in SQL, never by fetching other material and
filtering it in the browser.

Visibility is the goal domain's own list (`SourceGoalService.list` with
`withUnavailable`: topics and, per topic, the Sources the viewer may no longer
read through ownership, Project or consent drift, which are withheld here as on
the topic page) plus `goalVisibleSql` and `goalItemReadableSql` evaluated at
read time, so losing a membership, Project or Source permission removes the
content immediately. A copy the viewer reads only in summary keeps its title
and address but no body-derived signal: selection becomes `unjudged`, the
reason is dropped, `evidenced_change` becomes `unknown_freshness`, and it has
no `reader_path`; a judgment read only in summary does not recommend.

Paging and order: one query over every readable topic groups copies by
canonical address and pages by keyset (`order_score`, latest collection,
key), so there is no per-Space pre-cut and no merged ceiling. `all` is newest
first. `recommended` orders by a stable score: judged important (+4), new or
changed publication (+2), found by several topics (+1 each, up to +2), from a
topic the person manages (+1); `ranking.factors` names the parts that applied.
Merging keeps every readable copy's provenance, the best title (full copy
first), the earliest publication time and the first collection time. Egress (`external_model_allowed`) and Source licensing remain
separate checks; this page does not send content to any model.

### Personal recommendation preferences (`recommendation/`)

The Recommended view adds a per-person adjustment to the stable score
(`ranking.personal`: `adjustment`, `reasons`, `feedback`); it never changes
which results are recommended, All results, collection, storage, search or
reminders. Evidence is the person's own, re-checked against what they read now
(`recommendation/preferences.ts`): copies opened in the Reader after the last
reset (not serendipity opens), copies whose **current star was set** after it
(`source_item_user_states.favorited_at`, set only by the false→true change in
`SourceItemUserStateStore.setFavorite` and cleared on unstarring, so a later
progress or status write on an old star never counts it again, while a new star
after unstarring does; migration `0064` dated existing stars by their row's
creation), "More like this"/"Not interested" (`/feedback`), and results the
page recorded as really shown (`/shown`) on several days without being opened.
Each topic's and Source's learned weight (−2…+2) is replaced by the person's
explicit setting (`/preferences`: more/less/neutral/learned). `/reset`
(`confirm: true`) deletes feedback, settings and showing history and moves
`reset_at`, so earlier reading no longer counts. Rows live in four
`information_recommendation_*` tables in the person's Personal Space and name a
result only by a SHA-256 of its key. A Source is weighted, listed, named or set only
while the person reads it themselves (`readableSourceSql` in `preferences.ts`: not
deleted or archived, admitted by its consent without oversight, and its own
Project-scoped content gate); a Source merely used by a shared Project topic they
read — e.g. another member's private Source — is refused (`404`) and never listed.

`GET /me/information-center/recommendations/preferences` lists every topic
and Source the person reads with evidence and weights, and their marked
results (titled only while still readable; others counted in
`hidden_feedback`). With `space_id` + `project_id` (the Project's Information
tab; either alone is 422, a Project no longer read is `404
information_scope_unavailable`) it lists only that Project's topics, the
Sources they use and marks made through them (`scope` in the answer). Weights
have one basis, shared with the Recommended ranking (`readModel.ts`
`weightTopics`): outside a Project every topic the person reads (a Space, topic or
Source filter never changes them), inside a Project that Project's topics only, so
the Project tab never reflects evidence from elsewhere. The dialog says so, its
reset confirmation states that a reset is person-wide, and a failed or refused
read or save drops what it showed.

### Alerts (`alerts/`)

The person's own alerts, separate from Recommended (preferences, "Not
interested" and reset never change them). Schema `informationAlerts.ts`,
migration `0065_information_alerts`: `information_alert_rules` (person- or
agent-created; `active|paused|cancelled`, soft cancel),
`information_alert_settings` and `information_alert_deliveries` (unique per
person and `dedupe_key`).

- **Queueing** (`queue.ts`): `materializeGoalBatch` calls
  `queueCollectionAlertsSafely` in the same transaction (in a savepoint, so an
  alert failure never loses a collection) after an ordinary collection only:
  a backfill (`history`) or a topic's first-collection `baseline` never
  alerts. Candidates are the run's new memberships and delivered changes
  (`source_goal_item_changes`), never `not_selected`. Whether one is fresh is
  decided **per recipient** from what they may see (`viewOf`): a reader of the
  summary alone sees `unjudged`, `unknown_freshness` (for an `evidenced_change`),
  no change and no excerpt, exactly as `items` shows it, so only a stated new
  publication (or a Channel's new link) alerts them and a keyword matches their
  title only; with the full copy, an `unknown_freshness` result counts when
  important and a cited change counts. Explicit rules come first (topic; Source
  — matched only to the candidate's **own** Source, so a batch from several
  Sources never cross-alerts, and only while the person reads that Source
  themselves; keyword across everything or one topic; important change = an
  `evidenced_change` they may see); without one, the topic's owner with
  `proactive` on gets a proactive alert only at **high** priority (`urgency.ts`:
  the collecting Agent's per-item `urgency.level='high'`, a stated deadline
  within seven days, or a cited change to an important result, each from what
  that person may see); everything else stays in Recommended. The topic must
  still run (not paused or deleted), and each recipient's copy is checked with
  `readableCopies` for this topic, item and Source. `readableCopies` applies the
  topic list's own Source gate (`goalSourceAvailableSql` /
  `goalChannelAvailableSql` in `sources/goals/access.ts`, the SQL form of
  `readableGoalSources`): the copy's Source — and a Channel topic's own Channel
  Source — must be read in full by the person and belong to the topic's owner and
  Project, so a shared Project member never gets a copy, alert, rule or
  preference (`readablePreferenceTarget` applies the same gate) through a Channel
  topic on another member's private Source. The freshness, rule match and
  priority come from `alerts/assess.ts`, the one basis every later stage reuses. Dedupe, under a per-person
  and result transaction lock: one alert per result whatever topic, Source or
  rule finds it (`new:<key hash>`, never after any earlier alert on it) and one
  per distinct cited change (`change:<key hash>:<evidence hash>`); a genuinely
  different later change alerts again.
- **Channel follows** (a Source monitor's own topic, no goal items):
  `extractionWorker.ts` queues `queueChannelLinkAlertsSafely` in the scan's
  transaction when it creates an item's **first** link to the Channel, for each
  running Channel topic of that Channel — never on a backfill page, the
  Channel's baseline (until its first **successful** ordinary scan:
  `channelScanSucceededSql`, the `succeeded_at` the extraction worker records on
  the Channel's `source_channel_scan` task only on success; a failed scan moves
  `last_run_at` but never ends the baseline, so the first good scan after a failed
  one still alerts nothing and the next one alerts normally) or a rescan that
  matches an existing link. The same rules, per-person view,
  proactive deadline urgency and dedupe apply (no judgment or change exists, so
  an important-change rule never fires); two follows of the same Source alert the
  person once. A Source rule may name a Channel topic's Source.
- **One judgment at every stage** (`alerts/assess.ts`, `judgeAlert`): the
  dispatch, each quiet-hours retry, the WeChat send under its lock, a rule or
  settings edit and the history all re-read the person (active), the rule (not
  paused or cancelled; its **latest** keyword and `urgent`), the follow (still
  running; a Channel topic's Channel not archived), `proactive`, the copy
  (`readableCopies`: this item through this topic and this Source), a Source
  rule's Source (`readablePreferenceTarget`) and the result as collected now
  (membership judgment and delivery, title, excerpt, the cited change the alert
  was raised for, and the collector's urgency recorded at queueing as
  `agent_urgent`, migration `0066`). From what the person may see now
  (`viewOf`: a summary reader has no judgment, change, excerpt or collector
  urgency) the result must still be fresh, the rule must still match and a
  proactive alert must still be high; the priority is recomputed (`urgent` rule,
  or a high urgency they may see) and stored. So a copy downgraded to its summary
  withdraws an alert that was fresh only through importance or a change
  (`evidence_unavailable`), and a deadline only the excerpt stated no longer
  passes quiet hours. A failure withdraws it (`withdrawn_reason`: `rule_changed`,
  `evidence_unavailable`, `no_longer_urgent`, `access_lost`, …).
- **Dispatch** (`dispatch.ts`, Job `information_alert_dispatch` on the
  existing queue) runs that judgment, then quiet hours (the person's time zone,
  `quiet.ts`) hold it until they end (`JobDeferredError`), except a high-priority
  alert when `urgent_during_quiet` is on. Delivery is an in-app Activity pointer
  (`OperationalAlertService`, kind `information_alert`, generic text by the
  current priority, no title, address or Project). WeChat only when the person
  turned it on and is connected: the content-free reminder through
  `WechatConnector` under the per-person delivery lock, where the judgment, the
  `wechat` setting and quiet hours are applied again before the `queued →
  attempted` claim. A reminder whose lock was busy stays
  `wechat_status='queued'` after the Inbox pointer was sent; its retry resumes it
  without repeating the pointer, waits (`queued`, the Job deferred to their end)
  when the retry falls in quiet hours unless it is still high and urgent alerts
  may pass, is `skipped` when the judgment fails, and is sent once even when
  several workers race. Email has no transport on this instance
  (`email_available: false`).
- **Edits re-judge what waits** (`store.ts`): changing a rule's keyword or
  `urgent` judges its queued, held and pending-WeChat alerts again (withdrawn or
  skipped when they no longer qualify, priority updated) and queues a dispatch
  for each held or pending-WeChat one; new quiet hours or a changed urgent
  exception do the same for all the person's waiting alerts, so nothing goes out
  by an old keyword, priority or window. Dispatch is idempotent (row lock, claim).
  Creating the same condition again reuses the rule (`createRule`); when that
  changes its `urgent` mark, what it has waiting is re-judged the same way at
  once. Re-creating a cancelled rule takes a place under the 100-rule limit
  (`RULE_LIMIT`); an active or paused one already holds its place.
  An active or paused rule is the one reused when a cancelled one shares its
  condition; editing a keyword onto another live (active or paused) keyword
  rule's keyword in the same scope — the same `goal_id`, or both anywhere
  (`IS NOT DISTINCT FROM`), case-insensitive, the edited rule itself and
  cancelled rules ignored — is refused (`information_alert_rule_duplicate`,
  409), so one condition is one live rule. The scope is the one `createRule`
  reuses by: the same keyword in another topic, or anywhere beside one topic,
  is a different condition and is allowed. `AlertsDialog` shows the refusal
  under the keyword field (English and Chinese) and keeps the typed keyword for
  another edit.
- **One writer at a time per person** (`lockAlertWriter` in `store.ts`): every
  rule and settings writer — the person's page commands and their Assistant's
  `information.alert.manage` — takes the transaction advisory lock
  `information-alert:<person>` after `lockPersonalReceiptSpace` (users, then
  membership, both `FOR SHARE`, which do not exclude each other) and before
  reading the same condition, the rule count or the Assistant's daily budget. Two
  writes of one person, on separate connections and idempotency keys, run one
  after the other in one lock order; other people never wait. The Assistant no
  longer upgrades its shared `users` lock to `FOR UPDATE` (two Assistant calls
  used to deadlock on that upgrade).
- **Read** (`read.ts`): `GET /me/information-center/alerts` returns settings,
  rules (a topic or Source named only while still read — a Source by the person
  themselves; otherwise `available: false`) and the last 30 days' alerts (up to
  50) except withdrawn ones, each judged again in history mode (`judgeAlert`
  without the still-waiting checks): named only while the copy through that
  topic, item and **Source** is still read (and a Source rule's Source by the
  person); a copy still read in full shows the reason and priority it was sent
  with, one now read only in summary shows only what its title supports (else
  hidden). The others are counted in `hidden_alerts`. The Inbox pointer carries
  no result and opens this list (`?alerts=open`).
- Pausing or cancelling a rule, or turning `proactive` off, withdraws its
  waiting alerts. It also skips the WeChat reminder of any of its alerts that
  went out in-app while the reminder still waits (`queued`); the Inbox pointer
  stays in the history. Turning `wechat` off skips all the person's waiting
  reminders and no one else's. Resuming or re-creating the rule, switching back
  on, or an old Job retry never revives or repeats them.

## Assistant tools

Offered only on the person's own Web personal Assistant turn (no Room, not
delegated, no Project list; `scenarioToolAllowance.ts`), listed in the
`information-center` conversation policy and the personal Project reads of
`workSkill.ts`.

- `information.center.read` (policy `information.center.read`, no side
  effect). Candidates come from the same reads as the page, then every row is
  re-checked inside one repeatable-read transaction under the personal
  Assistant lock and each Space's model-egress fence: launch re-authorization
  (`launchReads`, the run's recorded destination), the goal and item read gates
  again in SQL over the shared membership relation (`GOAL_MEMBERSHIP_SQL`, so a
  Channel topic's collected items count as copies), the Source's consent
  allowing external model egress, and `personalSourceRelease` per item
  (`reader` at `summary`, judged then collected). A row that fails any check is
  counted in `withheld`, never named. A Channel topic titled by its "Source —
  Monitor" label (no plan yet) keeps that title only when its Channel's Source
  connection passes `personalSourceRelease`; otherwise the topic is listed with
  `title: null` and the next step says so. `show: follows` lists each topic's
  `sources` (id and name) only for a Source the person reads themselves
  (`readableSourceSql`) that `personalSourceRelease` releases to this
  destination, each recorded as a model-context source and a `source_connection`
  agent data read; the others are only counted in `sources_withheld`. That is
  the one place the model may copy a `source_connection_id` from for a Source
  alert rule. Every Source name given (a Channel label's or a topic Source's) is
  delivered once more with `collect` in the same snapshot (its connection held
  until the read commits; a change in between is a `409`), so the session records
  that Source as the context's dependency; a Space that gave only topic titles and
  state records none, never an unverifiable entry that would reset the context.
  Released rows carry title, address, times, reason kind and copy pointers
  only: no judgment text, excerpt or reason prose. Every released Source is
  recorded as model-context source and authority on the session, and as an
  agent data read (`source_goal`, `source_item`, and `source_connection` for a
  released Channel-label title). The browser's merged page is
  never handed to the model.
- `information.follow.propose` (policy `information.follow.propose`, owner-only
  proposal `information_follow`, gate class `direction`). The duplicate check
  reads all of the person's personal topics in the run's Space (not the
  page's ranked top five). Only an **equivalent** one (same normalized request)
  is reused without asking (`reuse_basis: equivalent`): already followed and
  not paused → `information_follow_already_following`, unless it is checked
  less often than the person asked → `information_follow_frequency_differs`
  (its results are not passed off as meeting the request, nothing is drafted
  or scheduled twice; `schedule.update` changes its frequency). A topic that is
  only **similar** (Dice ≥ 0.6, e.g. "Battery recycling policy" vs "…
  technology", 追踪电池回收政策 vs 追踪电池回收技术) is a hint, never taken as
  covering the request: the `create` card lists it (`similar_here`: at most 20
  shown, the rest counted in `similar_here_count`; when it lists only some, the card
  says how many there are, how many are listed and how many are not, and that
  any of them changing makes it outdated; a card without the count claims no
  unlisted ones; the whole set is bound by the
  server-only `similar_here_digest`, a SHA-256 over the sorted ids stripped from
  the card read). Titles and ids stay on the owner's card: the model result
  carries only `similar_here_count` and the instruction to copy a chosen
  topic's `goal_id` from `information.center.read show follows` (also on
  idempotent replay and re-placement). The card says accepting adds a separate topic with its own schedule
  and results while those stay as they are; if the person prefers one, the
  Assistant drafts again with `use_goal_id` (a personal topic they manage in
  that Space, else `information_follow_not_reusable`), giving a `reuse` card
  with `reuse_basis: chosen` that says the topic keeps its own scope. Reuse
  never widens scope (personal, same Space, managed by the person) and never
  adds a schedule; frequency stays with `schedule.*`. `goal_id` asks to
  `adjust` a personal topic the person owns in that Space
  (`information_follow_not_adjustable` otherwise). The executor is bound
  when drafting and shown on the card (`executor`: Agent, Profile, model,
  search path): for a new topic the person's own active Agent with an enabled
  Profile (default first, never the managed Assistant, which cannot run a
  topic's planning or collection); for `reuse`/`adjust` the topic's own Agent.
  With none, nothing is drafted (`information_follow_executor_required`) and the
  Agent is told to have the person add one under Agents → New Agent. A frequency
  the card does not apply (`adjust`, or `reuse` of a topic already followed or
  paused) is kept as `requested_interval_seconds` and shown with the way to
  change it (`schedule.update`), never dropped silently. Only a card that starts
  a follow (`informationFollowCardStarts`: `create`, or `reuse` of a topic
  neither followed nor paused when drafted) shows a frequency and budget it
  applies; a `reuse` card of a paused topic is titled as keeping it and says,
  in the card, summary and result, that it stays paused and how to resume it
  (topic page or the Assistant, then ask again to follow). The stored summary puts every
  condition before the request, so only a long request is shortened. Cards are
  private to the owner, idempotent per key and re-placed rather than duplicated
  in the session. Acceptance is serialized per person and Space
  (`information-follow:<space>:<person>` transaction lock) and re-validates:
  the bound executor exactly (`information_follow_executor_unavailable`; no
  other Agent or search path is substituted; a card without one is outdated)
  and its runtime configuration: `executor_binding`, an HMAC (instance master
  key, HKDF `information-follow-executor-v1`) over the Profile's runtime key,
  backend, provider, model, host, workspace, installation, configuration and
  policy, stored only in the server-side payload (stripped from the card read,
  never in a model result). A change behind the same Agent/Profile ids refuses
  as `information_follow_executor_changed` (nothing runs; a card without a
  binding is outdated), and asking again drafts a new card: pending cards are
  re-placed only with the same binding;
  for `create`, an equivalent personal topic accepted first (same Space, same
  normalized request) under the same executor is reused — already followed →
  `already_following` (with `frequency_unchanged`), paused → left paused,
  unfollowed → `followLocked` with the card's limits — while a similar set that is no
  longer the drafted one (digest over all of it, not the 20 shown; e.g. a
  new similar topic appeared, or one left the set) or an equivalent one under
  another executor refuses as `information_follow_card_outdated` (no fuzzy
  merge, no widened executor; similar topics the card was drafted with stay as they are; a card drafted
  before the digest that named any is outdated; asking again drafts a new card);
  otherwise `SourceGoalConversation.beginIn` with key
  `information-follow:<proposal>` and the bound Agent/Profile/search path (one
  topic, one schedule, first planning run queued after commit). `reuse` →
  `followLocked` only when no follow exists and the topic is not paused (it
  never resumes a paused topic; results carry `paused`). A keep-only card
  (drafted followed or paused) never starts a follow: if the topic is by then
  neither followed nor paused it refuses as `information_follow_card_outdated`.
  A pending card is re-placed only when its drafted `goal_status`,
  `current_interval_seconds`, `reuse_basis`, `similar_here_digest` and executor
  binding still match; `adjust` → `sendIn` with the bound Agent. Pause,
  resume, run and frequency stay `schedule.*`.
- The Web personal Assistant panel shows the card under the turn that drafted
  it (`GET /api/v1/me/assistant` adds the owner's own `information_follow`
  previews as `action_previews`); the owner's Proposal read carries
  `information_follow` (the payload without its type tags), which the shared
  `ActionPreviewCard` renders localized (`InformationFollowCardDetails`:
  action, topic, executor, frequency, budget, who sees it, effect, similar
  topics kept separate or a chosen topic's scope, the full request) and, after accepting, what it did. Deciding refreshes the
  conversation; it does not start an Agent turn.
- `information.topic_relation.manage` (policy `information.relation.manage`,
  durable). Creates or revokes a relation with `created_by='agent'` and the
  run id, through the same repository and read checks as the page, so history
  and undo are shared. At most `INFORMATION_AGENT_RELATION_DAILY_BUDGET` (20)
  agent creations plus revocations per person per day; a no-op costs nothing;
  an end the person cannot read is refused as `information_relation_refused`.
- `information.alert.manage` (policy `information.alert.manage`, durable).
  Lists, creates, updates (pause/resume, urgent, keyword), cancels rules and
  sets alert settings through the same `alerts/store.ts` as the page, recorded
  as the agent with the run (`created_by='agent'`, `agent_changed_at`). At
  most `INFORMATION_AGENT_ALERT_DAILY_BUDGET` (30) agent changes per person per
  day. A target the person cannot read is refused; it never reads results. Its
  model result carries rules by id with `target_name: null` (this tool proves no
  release or read record for a name; the model matches ids against
  `information.center.read show follows`).

## Information Library

The person's own retained copies of public originals ("My library" tab). It is
the one place Information Center content outlives its follow: every other read
here is a live projection. Tables (`information_library_*`): one entry per
owner, Space and original (canonical address, else `item:<id>`); one body per
owner, Space and normalized-body hash (`source_reading_body_hash`: NFC,
collapsed whitespace), stored once as TOAST-compressed text as it was
collected, so the filter of the tab and the search normalize it, and the typed
words, the same way (`library/typedWords.ts`); one version per
distinct body of an entry; and one origin per Source item and follow or act
(goal, Project, Source name, first/last collection).

- **Where and who.** An entry lives in the Space its original was collected in
  (B4/B5: nothing is copied into another Space) and is read only by its owner
  while an active member of that Space. That gate is independent of the
  follow, Project and Source: stopping or deleting the follow, archiving or
  leaving the Project, or deleting the Source or its item keeps it readable;
  leaving the Space hides it. Origin labels (follow `goal_id`, Project, Source
  name) are shown only while the owner still reads that follow, Project or
  Source. No other member, Space admin, Agent or model reads it; Agent tools
  are not offered it at all (`personReadCoverage.json` records the four reads
  as withheld, export as a side-effect read).
- **What enters — proven, never assumed public** (`library/intake.ts`). An
  `external_url`/`feed_entry` item (no internal record, upload or file, not
  Agent-supplied) the person reads in full through its own gate, recorded with
  a full-text retention policy; its Source live, not archived, credential-free
  (a connection's credential is fixed at creation and cannot be detached), with
  a consent subject list naming no one but its owner (`PUBLIC_SOURCE_SQL`; a
  missing list refuses) and a current policy that still retains full text
  (`retainedAnalysisPolicySql`). The body is the latest original from
  `sharedOriginalVersions` (snapshot, Artifact and Source full ACL, reader
  consent at capture time, no analysis role, deterministic extraction method),
  not untrusted or `agent_provided_unverified`, and both its address and
  fetched address pass `publicEvidenceUrl` (http(s) only, no userinfo, token,
  session or presigned parameters; an empty `fetched_url` refuses). The
  snapshot itself must prove where it came from
  (`sources/captureEvidence.ts`, `CAPTURED_THROUGH_PUBLIC_SOURCE_SQL`): its
  connection is the item's Source, its body Artifact and snapshot name the same
  succeeded `extract_text`/`snapshot` job of that item, and its
  `source_capture` evidence — written by the extraction worker before the fetch
  (`sourceCaptureEvidence`: connection, owner, access revision, live and
  credential-free with owner-only subjects) — names that Source and its current
  owner and says it was public then. So a credentialed or third-party Source's
  fetch of the same address, a capture whose Source state was not recorded
  (older captures, hand-written bodies) or a Source that was not public at
  capture never enters, while every new public collection does. Anything
  unproven is refused (`information_library_not_retainable` for an explicit
  keep). Only the extracted text, title and address are kept.
- **Personal vs team** (by `spaces.type`). In a personal Space, its owner's
  follows (including personal Projects there) retain automatically, read or
  not, starred or not (`basis: follow`). In a household or team Space nothing
  is automatic: only the person's own star (`reading.favorite.set`; unstarring
  keeps the copy) or "Keep" (`information.library.keep`) retains, and only an
  item and Source shared with the whole Space **and restricted to no Project**
  (a Project-isolated item or Source is never team-public).
- **Real success path.** Intake runs inside goal materialization right after
  `associateGoalItems`, after a successful `extract_text`/`snapshot` job (the
  first materialization has no body yet; the extraction job fills it), and when
  a connection scan links an item to a Channel whose body was already
  extracted (no new job is queued for it).
  `retainSafely` never fails the collection: a savepoint inside a caller's
  transaction, its own transaction on a pool, and its own `BEGIN`/`COMMIT` on a
  checked-out client that is not in one. It writes no notification, activity or
  interest signal.
- **Dedup and versions.** One body per owner, Space and normalized hash; a
  repeat or formatting-only capture adds nothing. A version's `captured_at` /
  `last_captured_at` are the real capture times of the first and latest
  extraction with that text; the current version is the latest captured, so a
  late older capture changes nothing and a revert to an earlier text makes that
  version current again. Versions compare line by line (`?compare=`; bounded by
  lines and total characters, else "too long"). Identical current text at
  several addresses is one merged result (`same_text_entry_ids`) in list and
  detail alike: one reading state (furthest), star (any) and every origin.
- **Lifecycle.** "Remove" (`confirm: true`) and "Never keep" (`block`, with
  `scope_entry_ids`) act on a merged result whole. The command takes the
  owner-and-Space locks first and re-reads the whole group under them; a
  request that does not cover it is refused
  (`information_library_scope_changed`, with the current `scope_entry_ids` —
  the owner's own entries only), and the page asks to confirm that scope again.
  The list forms merged results before applying filters, so a filtered list
  still names each result's whole group.
  Removal deletes only the owner's copy, versions and origins (tombstone kept)
  and reports the count actually removed. Only an explicit keep, or a running
  follow whose membership of the item began after the removal, retains it
  again (`recollected_at`, shown as "Collected again after you removed it");
  re-extraction, the same follow finding it again or a paused follow does not.
  A Channel topic's membership time is its link's creation, not `matched_at`,
  so a rescan matching the same item again never revives it. Intake and body cleanup take per-owner-and-Space
  advisory locks in one order, so body reuse never races deletion.
- **Annotations, Notes and the text of PDFs.** Below the documents the page, like [Reading](library.md) and the search
  of a Project's Materials with the same component, shows where the words stand in the
  person's annotations and Notes, each Space for itself (`ReaderSearchResults.tsx`, `GET /reader/search`), and
  offers *Extract text so it can be searched* for one PDF or all that are chosen (`SearchableTexts.tsx`,
  `GET /reader/searchable-texts`, of one Project's material on a page of that Project). Each is the item's ordinary `extract_text` action, at most four at a time, without a
  model. A PDF opened from a result gets `find=<words>`. Reading and Materials show there also what the search below finds with
  `match=text`: live material read in full whose extracted text has the words, without titles, kept copies or summaries. With a
  Project that is all its Materials list, linked material too, each item under its own gate, opened in that Project. See [the Reader](../architecture/READER.md#searching-annotations-and-the-text-of-pdfs).
- **Default search, merged with live material.** `GET
  /me/information-library/search?q=` (`library/search.ts`,
  `InformationLibrarySearchQuerySchema`; the page's search whenever the list
  shows kept copies without a reason filter) returns one result per merged key,
  joining in one keyset page (key, latest time; ≤ 50; the cursor's timestamp
  and bounded key are checked, `information_library_cursor_invalid`) the
  person's own retained entries (title, address or any version's text) and the
  `source_items` they read **now**, each through its own gate. Live material
  is what reaches the person through a Project they read
  (`goalItemReadableSql` and the Project read), their own personal material
  (including uploads, page monitoring observations and old items without
  `source_capture`, read under their original permission), a topic they read
  (a follow's members, a Channel topic's links: `GOAL_MEMBERSHIP_SQL` with
  `goalVisibleSql`) or a Channel they subscribe to; internal records
  (`source_object_type`) and items of a deleted Source are never searched.
  A copy read in full matches by title, address, excerpt and its current
  extracted text (the Reader's own full artifact gate,
  `sourceDerivedArtifactReadableClause`, NFC and collapsed whitespace); full
  copies merge by address, and identical normalized text of at least 200
  characters at several addresses is one result (`text:` key); similar text is
  not merged. A copy read only in summary matches by its **title alone** and is
  its own result (`item:` key): no address, excerpt or text match, no merge
  with another copy, no Reader link. Matching only chooses the page; its
  copies are then read again by key through the same gates, so a result found
  by a retained version's text still lists every live place, and a copy that
  disappeared between the two reads is dropped (a result left with none is not
  returned). Live copies are never copied into the library; a result lists
  every place (`retained[]` with Space and capture time, `live[]` with Space,
  Project, item type, full or summary access and Reader path), each copy with
  its own `freshness` and `trust`, its first/last seen time, the result's
  `freshness` (`live` while a live copy is read now, else `retained`) and
  `trust` (`original_permission` or `public_capture`), and the person's
  furthest reading state, Reader progress (`reader_positions`) and star across
  every copy. `space_id`/`project_id` narrow it on the server
  (`information_scope_unavailable` as above). Losing a Project or a
  subscription removes its live copies at once; the person's independent
  retained copy stays. Only http(s) addresses are rendered as links
  (`safeHref.ts`).
- **Project view of the library.** With `space_id` + `project_id` (either
  without the other is `422 information_library_query_invalid`, on the list as
  on the detail) the list and
  `GET /me/information-library/entries/:id` check the Project read first (a
  Project no longer read is `404 information_scope_unavailable`). A merged
  result is represented by an entry with an origin in that Project (`in_scope`
  first in the group's order), so its title, address and detail are that
  Project's copy and the detail opens in the Project's scope; the group's
  `same_text_entry_ids` stay whole for remove/block. The entry
  must belong to that Space and have an origin in that Project (else 404), and
  `origins` and the live Reader link come from that Project only. A merged
  result that also reaches outside the Project (an origin elsewhere, or a
  same-text entry without an origin there) has `scope_partial: true`; the
  Project view then offers "Manage in My library" instead of Remove/Never keep,
  since those act on the whole result.
- **Search, capacity, export.** `GET /me/information-library` searches title,
  address and every retained version's text (`q`), filters by Space, Project
  (still readable), reason and kept/never-keep, pages by a validated keyset
  cursor (`information_library_cursor_invalid`), and reports entries, versions,
  text bytes and stored (compressed) bytes; excerpts read only a text prefix.
  `/export` pages through everything, or one Space with `?space_id=` (over
  20000 entries refuses with `information_library_export_too_large`, never
  truncates; the refusal lists each exportable Space, its count and whether it
  fits, and the page offers exactly those per-Space exports); household/team
  copies leave their Space there; the count, the limit check and every page
  read one REPEATABLE READ snapshot, so originals retained or removed during
  the export never push it past the limit or appear twice or go missing
  between pages. They are exported only while
  `member_copy_out_enabled` allows it (others are listed in `withheld_spaces`),
  and each exported shared-Space original is a B11 `source_item` read.
  Attachments are not copied: the original link stays.
- **Backfill.** `GET /me/information-library/backfill` previews per Space with
  the same candidates and proofs, read-only (no write, no lock): new addresses,
  new texts, and removed/never-keep originals it would otherwise collect.
  `POST` applies it. Candidates with no keepable body, already retained at
  their latest keepable extraction (an Agent, untrusted, analysis or
  non-deterministic capture neither counts as a body nor keeps an item pending)
  and removed/blocked ones are excluded in SQL and walked by keyset. A run
  stops after 5000 proven candidates or 20000 read and returns `next_cursor`
  past everything it read, proven or not, so unprovable stretches never repeat;
  the preview takes the same `?cursor=` and counts exactly that window, the run
  takes it as `cursor`, and the page offers "Check the next part" for a window
  with nothing to add and "Continue" after a partial run
  (`information_library_cursor_invalid` for an altered cursor; the page then
drops that continuation). A complete run, or a preview that reaches the end of
the walk, clears "Continue", so no stale continuation is offered. The preview
  also counts, per Space, `skipped_unproven`: originals in that window whose
  public capture cannot be proven (no `source_capture` evidence because they
  were collected before it existed, a Source not public at capture, or a
  non-public address) and that no other origin in the window proves. The page
  says they stay readable where they were collected and can be kept after
  their follow collects them again; nothing is fetched again or charged to
  prove them, and they are never inferred public from their address. An empty
  body is nothing to keep and is not counted. It never revives or notifies.

## All Sources and a follow's Source choices

"All Sources" (`?tab=sources`, a persistent tab one click from the page) is the
person's Source inventory. It is a read over the existing Source, goal and
item gates (see the `sources` row above); it never deletes a Source, connects an
account or widens access — those stay on Source settings (`manage_path`,
`/sources/access` for credentials) and their own confirmations, and the problem's
`repair_path` points there or to the topic (reconfirmation, failing collection).

Each follow it lists can be given a **Source choice** by its manager, stored per
follow in `source_goal_source_changes` (see
[SOURCE_GOALS](../architecture/SOURCE_GOALS.md#follow-source-choices)):
`pinned` (collected first; the Agent cannot exclude it and a plan cannot drop
it), `excluded` (not collected for this follow from its next check; what was
collected stays; other follows of the Source are unaffected) or `none`. Commands
`source.goal.source_preference.set` (names the `expected_change_id` the page
showed, so a stale page never overwrites a later change:
`source_goal_source_change_superseded`) and `.undo` (only the latest, not yet
undone change). Pinning a Source the follow does not use yet must stay in the
follow's scope (the topic owner's own Source in the same Project or personal;
otherwise `source_goal_source_out_of_scope`). The Agent's bounded
`source.goal.source_adjust` and its reasons appear in the same history.

## Topic relations

`information_topic_relations` (owner's Personal Space, owner-only) records
`related`, `subtopic` and `merged_into` between two readable topics, with
`created_by` person|agent, optional reason and run id. Rows are never deleted:
undo sets `revoked_at`/`revoked_by`, so history stays correctable. Creating the
same active relation again is idempotent; reverse/cyclic merges and a topic
merged twice are refused (`information_relation_*`). Relations only group
topics for reading; they never change collection, access or Sources. History
and receipts show an end the owner no longer reads as `null` (and drop the
reason), so undoing a relation after losing a topic never names it.

## Project supply

`information_supply_grants` lets the manager of a topic supply a writable
Project in the **same Space** (`conditions.selection`: `important`|`all`;
`conditions.source_connection_ids`: the topic's Sources the owner explicitly
lets supply it, required on create). Supply is a live read-time projection
(`GET /api/v1/projects/:projectId/information-supply`), not copied rows. Each
read re-checks, per item:

- the grant is active and its owner is still an active member who owns and
  manages the topic, writes the Project and reads the item in full;
- the item's Source is listed in the grant and still shareable
  (`shareableSourceSql`): owned by the grant owner (also as consent owner), no
  credential, live, and a consent `subject_user_ids` array naming nobody but the
  owner — a missing or malformed list proves nothing and refuses, and having no
  credential alone never makes a Source shareable;
- **every** current Project reader reads the item through its own gates
  (`goalItemReadableSql`), so supply never widens access: one new reader the
  Source's consent does not admit stops that item for everyone.

Creating checks the same Source rules (`information_supply_sources_required`,
`information_supply_source_not_shareable`). Two creates with different keys
racing on the empty row resolve through the active-grant unique index to one
grant. Each grant reports `state`: `supplying`, `paused_access` (owner lost
the topic or Project write), `needs_sources` (a grant made before Sources were
named: it supplies nothing until made again) or `stopped`. Members see title,
URL, times, the suppliers' names and each supply's rule, state and count;
never the topic, its Sources, reasons, notes, reading state or credentials.
Revoking the grant, or the owner losing any of those rights, stops supply at
once.
When a membership change in the product removes the giver from the Project or
drops their write access (`PgProjectRepository.addMember`/`removeMember`),
`informationCenter/supplyAccessNotice.ts` records, in the same transaction, an
`information_supply_stopped` notice to the giver (opens My follows, where they
may revoke) and to the Project's owner-level managers (opens the Project's
supplies). The giver's notice is not bound to the Project (no `project_id` on
the activity or its payload), so it stays in their inbox after they lose the
Project, and carries only the grant and the reason; the managers' notice stays
under the Project's read. Removal deletes the member row first and then checks
the real `canWriteProject`, so a Space owner or admin who still writes the
Project gets no notice and their supply goes on. Neither names the topic, its
Sources or items; a still-open notice is not repeated.

Cross-Space supply is refused with
`information_supply_cross_space_unsupported`: a standing flow from one Space
into another is not an enumerated B4 exception and needs an ADR before it can
exist.

## Commands

Human-only, keyed (`idempotency-key`), person admission, policy action
`information.center.manage`; see [SYSTEM_ACTIONS](../architecture/SYSTEM_ACTIONS.md#information-center-commands).

- `information.topic_relation.create` / `information.topic_relation.revoke`
- `information.supply.create` / `information.supply.revoke`

The person's own alert commands (person admission, no Space):
`information.alert.rule.create`, `.rule.update`, `.rule.cancel` and
`.settings.set` on `POST /me/information-center/alerts/rules`,
`/alerts/rules/:ruleId`, `/alerts/rules/:ruleId/cancel` and
`/alerts/settings`.

## Frontend

`/information` (personal perspective, Global Rail and phone More menu):
Recommended, All results, My follows, All Sources and My library tabs (the tab is
in the address, `?tab=sources`; the tab row scrolls on phones); Space/Project/topic/Source
filters; items show reason, "why here" ranking factors, provenance (a copy read
only in summary is marked), a "not sent to external models" badge, Read (only
with a full-access copy) and Original links, and "Show more" follows
`next_cursor`. "Keep" sits on its own line under the item: a result merged from
several origins the person reads in full asks which copy to keep (Space /
Project · Source · topic; summary-only copies are never offered) and keeps only
that one, and a refusal names its reason (`not_retainable`, `blocked`, a copy
no longer readable, else generic). Manual and 60-second refreshes re-read every open page from the
start: only pages verified in that round stay; a later page that fails for an
ordinary reason ends the list there with "Try the next page again", a refusal
(401/403/404 or another account) clears everything, and a superseded or
aborted read writes nothing. My follows shows each follow's state, usage
and problems, relation and supply chips with Undo/Stop, the relation history,
the Organise and Supply dialogs (Supply asks which of the topic's Sources may
supply and explains Sources that cannot; chips show each supply's state), and
"Follow something new", which offers a natural-language and an address example
while empty, runs the duplicate check and then opens the existing Reading goal
creation in the personal Space with the checked text as its starting request
(`/library/reading/goals/new?request=`; nothing is sent until the person
confirms there), next to "Manage Sources and accounts".

Direct management in place (`InformationDetail.tsx`, `listPlace.ts`): the
filters are part of the address (`?space=&project=&topic=&source=`, shared by
the result tabs and My follows, which they narrow to one Space or Project), so
a link or Back returns to the same list. A result's title, its topic chip, its
Source and a follow's "Details" open a detail **in place** — a side panel from
`sm`, the full screen on a phone (shared Dialog: focus trap, Escape, focus
return) — addressed as `?detail=item:<key>|follow:<goal>|source:<connection>`.
Each detail states whose it is, what it affects (a Project follow's results
reach that Project's readers and a change affects everyone using it; a Source
choice changes only the chosen follow; reading changes nothing for others) and
what the person may do (manage or view only; who can change a Source's
settings), and acts there: Read/Original/Keep; Organise and Supply; a Source's
Pin/Exclude/Clear, history and fix link through the same `SourceRow`. Choosing a Project also
records its Space (choosing another Space drops a Project outside it), and
every change of the address starts from the latest address the page wrote, so
clearing a filter and switching tab in quick succession keep both changes. A
result opened from the list uses that verified read only while it is the list
read for the view and filters on screen (the list is bound to them; another
tab or a reload for new filters never reuses it); otherwise (any tab, a later
page, a refused list) it is read alone by its key in the view's scope, so it
never depends on the list's first page and a refused list can be retried
there. A follow waits for the follows read; a Source comes from the person's
own `sources` read and is read again on every page refresh. On a phone the
five tabs wrap as separate, spaced controls. Each read distinguishes loading, a failure
worth retrying (offline, 5xx: "Try again", nothing old shown) and a refusal
(401/403/404, account switch: "You no longer have access", what was shown is
dropped); only a completed read that no longer returns it says unavailable. Opening
a detail adds one history entry and moving between details replaces it, so one
Back (or close) returns to the list. Leaving for the Reader or a topic page and
coming Back to the same history entry re-reads as many pages as were open and
restores the scroll position (position only, kept per tab session) on the
element that scrolls the workspace: the Shell's `main[data-scroll-root]`, else
the nearest ancestor styled to scroll, chosen by what it is rather than whether
it overflows yet, so a list whose pages arrive late never binds the window; the
restore waits for the re-read and retries for a bounded number of frames,
stopping when the person scrolls; a fresh
visit starts at the top. Old `?tab=` links are unchanged.

Project side: Project Reading (`/projects/:p/sources`) adds **Information**
(`?tab=information`) beside Overview, Original materials, Following and Deep
readings. It mounts the same `InformationCenter` with the Project as its scope:
Recommended, All results, My follows, All Sources and My library, the same
in-place details (side panel, full screen on a phone) addressed as
`?info=<view>&detail=…`, without the Space/Project selects. Every read asks the
server for this Project only (`space_id` + `project_id` on `items`, `follows`,
`sources`, the library and its search), so another Project's or personal
material is never fetched; losing the Project read refuses them at once.
"Open in Information Center" links to `/information?space=&project=`. Older
links keep working: `?tab=library` and `?tab=all_sources` open Information on
My library and All Sources (`?tab=sources` stays the legacy alias of Source
management). The library's usage counts only copies that came through that
Project; backfill and export, which act on the whole personal library, stay on
the Information Center, linked as "Open my whole library". Nothing is copied
into the Project and no other member sees these copies.

Supplied items are part of the one Project material list
(Project Reading → Materials, `GET /spaces/:s/projects/:p/reading`). The
Reading query (`informationDigest/readingRepository.ts`) merges, by reading
identity, the Project's topics' results, its materials (saved, Source links,
corpus), the reader's own private links (only on their own HTTP page) and live
supply rows (`projectSupplyRowsSql` over the same `SUPPLY_SQL`, for grants
`liveProjectSupplyGrantIds` finds `supplying`) as `project_supply`
contributions carrying `supplied_by` and the collection time only: no summary,
rationale, topic or Source of the supplier. The viewer's own gates still set
the item's access level, so a supply unlocks no body; its address is kept for a
summary-only copy. `origin=following|material|supply` filters (part of the
cursor scope); each item shows "Here because" (Project topic, Project
material, your private link, supplied by …, Project recommendation;
`projects/reading/materialOrigin.ts`). With a topic filter, Materials shows the
topic's last outcome and time, so a failed check is never shown as nothing new.
A Project writer can choose items ("Add to note") and "Save N to the Project
note": `knowledge.note.jot` with `reading_materials` (one idempotency key per
prepared selection; the canonical note command's writer check and audit). The
browser sends only each chosen row's copy ids and its labels; inside the note
write transaction `sources/projectNoteMaterials.ts` share-locks the live supply
grants and resolves each row to one copy that has a Project-wide reason now
(saved/linked/corpus material, a Project topic, a Project recommendation —
every current Project reader reads the copy — or a live supply) and that the
writer reads. Title, address and why come from that one copy; its own address
only when every reader reads it in full, a supply's address as its permitted
field. A private link is never a reason, mixed addresses are not one row, and a
row resolving to nothing refuses the whole write (409
`project_material_unavailable`, nothing written); the page then refreshes and
drops choices that left the list. Only a person on the web/public API surface
may send `reading_materials`; an Agent or job is refused. Nothing is written
unless the person asks. `ProjectSupplySection` on the
overview (and in Materials with `origin=supply`) shows only each supply's
giver, rule and state, linking to Materials instead of listing items twice.

Agent side: `project.reading.list` reads the same list without private links
and judges each row's copies one by one (`releasedCopy`): a copy needs its own
Project reason (`projectCopyReasons` in `sources/projectNoteMaterials.ts`:
`project_material`, `project_topic`, `project_digest`, `supplied`; never a
private link or another copy's topic or supply), the `origin` filter's reason,
every conversation audience member's full read and the Source's model release
(`document()`), and with `q` a match on its own title or address. The first
copy passing all of them names the row (`item_id`, title, address and
`visible_because` from that copy only); two members each reading a different
copy are not a shared release. A page whose rows are all refused is skipped, at
most five pages per call, and the cursor is returned. `scope()` admits a
supplied item, but a title-and-address supply is never listed to the model or
read. Revoking the grant or the owner losing rights removes it at
once.

The Information Center’s secondary navigation includes Reading and Source
settings. The `source` module and its routes stay registered, so `/sources`, `/sources/access`,
`/sources/:sourceConnectionId`, topic pages and their history keep working as
deep links under their own permission checks, and are linked from My follows
and Project Reading. Each scheduled Source monitor is a Channel topic of the one
collection scheduler; its Source page links to the topic's controls instead of
its own pause/scan, and the topic list no longer offers "Import existing" (the
mapping POST was removed; an old `?channel_id=` link opens the topic read-only).
Channel topics produce no `source_goal_items`; their results are their own
Channel's collected items, read through the shared membership relation
(`sources/goals/membership.ts`) by My follows, `items`, Reading by topic and
supply, with every read gate unchanged and no judgment made up (`unjudged`,
`unknown_freshness`, so not recommended on their own); see
[SOURCE_GOALS](../architecture/SOURCE_GOALS.md#channel-topics-one-collection-scheduler).
All Sources: `SourcesPanel.tsx` (counts, search, scope and state filters, per-Source card with problem and fix link, follows with Pin/Exclude/Clear in a confirmation dialog with an optional reason, change history with Undo).
Alerts (`AlertsDialog.tsx`) open from the personal page header (never in a
Project's Information tab) and from an Inbox alert (`?alerts=open`,
`activityPointers.ts`): settings (proactive, quiet hours with time zone, urgent
exception, WeChat when connected, email unavailable), the person's conditions
(pause/resume, urgent, edit a keyword rule's keyword in place — saved only when
changed and at least two characters, with a note that what it has waiting is
checked again — remove after confirmation), adding a condition from
their follows and Sources, and recent alerts (Open shows the result in place).
A failed or refused read or save drops what it showed.
Browser verification: `apps/web/src/__tests__/information-center.browser.mjs`.

## Not yet covered

- All Sources: adding a brand-new public Source to a follow stays the existing
  plan write + owner confirmation (no autonomous activation by the Agent);
  Project-scoped goals' collection-queued extraction is not yet verified
  against Project analysis items; an account, a paid Source, wider authority and
  permanent deletion are not offered here (Source settings and their approvals).

- Information Library: attachments are not retained
  or fetched by the library (a live copy's attachments open on demand in the
  Reader or the original); a retained copy has no in-place reading progress or
  annotations of its own (the live Reader is linked while an origin is still
  readable); uploads and page monitoring observations are searched live under
  their own permission but never retained as public captures; Agents and
  multi-person audiences are never given library content.

- Per-item model-egress grants and their revocation: release today follows
  each Source's consent (`allow_external_model_egress`, allowed agents) and
  each Space's egress setting.
- A follow card cannot change the collection interval of an existing topic
  (it says so and points to `schedule.update`; a rule faster than the approved
  limit still needs the owner's follow confirmation on the topic page), and
  `reuse` never resumes a paused topic; `schedule.set_status` does.
- A conversation whose model read `show: follows` records those Spaces without
  Source dependencies, so its vendor session is never resumed (the next turn
  starts a fresh context); item reads are recorded with their dependencies and
  resume until a revocation.
- Cross-Space supply (ADR needed, see above).
- Alerts: proactive alerts go only to a topic's owner (other readers need their
  own rule); there is no digest of normal-priority alerts. Channel follows'
  `following_updates` pointer is unchanged (alerts only). Channels: in-app
  (Inbox pointer) and WeChat only. Email: no transport — the Gmail Source is
  `gmail.readonly` and sending would need a new scope and credential, which is
  not added. Push: no Web Push / VAPID or mobile push service exists; the
  browser desktop notifications of Agent Work (`AgentAttentionProvider`, open
  tab only, own permission) belong to the Agent attention stream and are not
  used for alerts.
- A `monitoring.status` collector for supplies.
- PhD Application evidence in Project Reading: the plugin's discovery reads the
  one Project list first (`phd-opportunity-discovery` Skill) and keeps quoting
  only originals it read, but evidence it captured from public pages
  (`project.reading.read_public` receipts on Run events) is not yet listed in
  Project Reading; that needs a plugin-to-Project release under ADR 0030.
- An Agent cannot list a supplied item's title and address alone: items without
  a full read for every audience member are withheld whole.

## Tests

- Alerts: `server/test/informationAlertRules.test.ts` (pure urgency and quiet
  hours), `informationAlertsDb.test.ts` (real PostgreSQL, the whole chain on
  a local mock upstream: new follow → collection → library intake →
  Recommended; baseline and backfill never alert; one alert per result and per
  important change, a different later change once more; quiet hours hold and the urgent exception; preference
  reset leaves alerts; pause and stopped follow withdraw; the library copy stays
  searchable after the follow stops), `informationAlertsProjectDb.test.ts`
  (Project member rule, outsider refused, revocation withdraws, WeChat through
  a local fake iLink carries no content), `informationAlertsAccessDb.test.ts`
  (another member's private Source of a shared Project topic never named,
  weighted, ruled on or alerted; a Source rule only for its own Source in a
  mixed batch; a summary reader never alerted by a judgment, change or
  excerpt, the title still matching; consent lost after queueing withdraws
  before any channel; a WeChat reminder deferred by a busy lock resumed and
  sent once, also with racing workers; a keyword or urgent edit re-judging
  queued, held and pending-WeChat alerts; a full copy downgraded to summary
  withdrawing judgment- or change-fresh alerts, losing an excerpt deadline's
  priority in quiet hours and hidden from the history without reason or
  priority; withdrawn alerts not listed; a busy-lock WeChat retry deferred
  through quiet hours, an urgent one passing, each sent once; a Channel topic on
  another member's private Source neither named nor alerted; racing writes on
  separate connections and idempotency keys — 99 rules with a resumed and a new
  one stay at 100, the same condition twice is one rule — and a keyword edited
  onto another live rule refused, re-creation reusing the live rule over a
  cancelled one),
  `informationAlertsChannelDb.test.ts`
  (real connection scans of a local feed: Channel baseline and backfill page
  silent, a new link alerts a topic, Source or keyword rule, a rescan does not,
  two follows of one Source alert once, an urgent deadline proactively and
  through quiet hours, paused rule and stopped follow withdraw, an archived
  Source withdraws; a failed first scan keeps the baseline, the scan after the
  first success alerts), `informationCenterAssistantDb.test.ts`
  (`information.alert.manage` and its budget, two Assistant calls and a page
  write of one person racing without deadlock, each budget step counted once,
  rules without names, a Source rule
  chosen from released follow Sources, withheld without egress; `show follows`
  collecting its named Sources as the session's dependencies, never
  unverifiable, and withholding them once revoked); Web
  `AlertsDialog.test.tsx` (unnamed Sources not offered; keyword edit in English
  and Chinese, failed save kept) and
  the Alerts step of `information-center.browser.mjs`.

- `server/test/informationCenterDb.test.ts` (real PostgreSQL): the one Project
  material list (Project topic and supply of the same address merged with both
  reasons, private link only for its owner, origin filters and their cursor
  scope, stable keyset pages, another Project and an outsider see nothing,
  write loss pauses and revocation stops supply), `project.reading.*` with a
  supply (found but not unlocked, gone after revocation),
  `projectReadingRecordsDb.test.ts` `project.reading.list` cases (same address
  with different titles where the representative copy is refused for this
  Agent, search hit only on the refused copy, origin needing the copy's own
  reason, wholly refused pages skipped, two members' private copies never
  joined for a shared conversation) and
  `project.monitoring.read` `existing_coverage` (the authoritative exact-config
  reuse on propose is covered in `projectInformationMonitoringDb.test.ts`);
  cross-Space
  follows, merged items and provenance, filters, outsider and membership loss,
  summary copies and Source ownership drift, paging past 100 merged items and
  ranking, duplicate check, relations and masked history, supply with explicit
  Source consent (credential, missing subject list, other subject, foreign
  Source, private item, new reader, consent drift, write loss, older grant,
  concurrent keys) and revocation, saving supplied items to the Project note
  through `knowledge.note.jot` (writer only, address, supplier and time, no
  reason), `reading_materials` resolved in the write (a private copy of the same
  address never names the line, a private link alone or mixed addresses refused,
  address withheld when a reader reads only the summary, refusal after the
  supply stops or a new reader cannot read, Agent actor refused, retry writes
  once), no Knowledge base writes.
- `server/test/informationSourcesDb.test.ts` (real PostgreSQL): All Sources
  lists used, unused and paused Sources with stats, follows and problems and
  nothing to another member (who also cannot choose for the follow); a person's
  exclusion stops only that Source at the next check (follow state `stopped`,
  history kept), a stale page and a plan write including it are refused, undo
  restores collection and cannot repeat; the Agent excludes/restores within
  scope with a recorded reason, never the last collecting Source, a Source the
  follow does not use, a person's choice or a credentialed Source; one failure
  notice per follow and Source; pause/delete end scheduling while history
  stays; every repair and authority stop (timeout, exhausted candidates,
  calibration revoke) notifies once and only an owner still in the Space; a pin
  on an archived, moved or summary-only Source is released; and a real
  follow's collection queues the extraction job itself, whose original then
  reaches the Information Library (and its merged search).
- `server/test/informationLibraryDb.test.ts` (real PostgreSQL): automatic
  retention of personal-follow originals (credentialed and third-party-subject
  Sources refused) surviving follow deletion, Project archive and Source/item
  deletion, invisible to another member; the snapshot's own Source, job and
  capture evidence (another Source's fetch of the same address, missing or
  non-public capture state, changed owner, empty fetched address, another
  item's job refused; a later public capture enters); the merged default
  search (a kept copy with a live Project copy, an old item without capture
  evidence and an upload under their own permission, progress and star, Space
  and Project scope with 422/404, revocation removing live copies while the
  kept copy stays, paging and an altered cursor, nothing for another member,
  nothing copied); merged results whole
  under filters, stale scope refused with the current one, archived Source
  names hidden; a Project view represented by that Project's own copy of a
  merged result (detail opens there; `project_id` alone 422); a Channel rescan not reviving a removed item while a new link
  does; backfill through unprovable stretches with a moving cursor matching its
  preview; team material only by star (canonical
  favorite writer) or keep, private items refused, Project name hidden after
  leaving the Project and the entry hidden after leaving the Space; versions
  (formatting-only ignored, deadline change compared), mirror text listed once
  with both origins, similar text separate, bodies stored once; remove (confirm
  required), repeat check vs genuine re-collection, block/unblock, other member
  refused, compression; backfill preview, apply, repeat and export.
- `server/test/informationRecommendationDb.test.ts` (real PostgreSQL): two
  people's different, explained Recommended orders; feedback, ignoring after
  recorded showings, settings, reset not rebuilt from earlier reading; a star
  set before a reset not counted again after a progress-only write, a new star
  after unstarring counted; the Project-scoped read (only that Project's topics,
  Sources and marks, 422 for a partial scope, 404 after losing the Project).
- `server/test/informationCenterAssistantDb.test.ts` (real PostgreSQL): the
  read tool only on the personal Assistant turn, per-item release against
  Source consent, internal-only Sources and Space egress, audit and session
  source records, Channel topic items (alone and merged with a planned copy of
  the same address) and Channel-label titles withheld without Source release,
  membership loss and the resume check after a Project
  revocation (`personalResumeStale`); follow card create, repeat, non-owner
  refusal, acceptance, first planning run, scheduled collection, pause, reuse
  of a followed paused topic (frequency not applied, then `schedule.update`),
  paused unfollowed and followed paused topics kept paused with no frequency
  or budget, keep-only cards refused after the topic was resumed or unfollowed,
  resume and a later worker tick, adjust; the executor bound on the card
  (managed-Assistant-only refusal, long request, the owner's Proposal and
  Assistant conversation reads, unavailable executor refused with no switch);
  concurrent acceptance from separate conversations (one topic, one planning
  Run), an older card accepted later, a similar card refused, an equivalent
  topic under another Agent refused; `followLocked` of an existing unfollowed
  topic; similar but distinct topics in English and Chinese (a separate topic
  created, an existing one chosen with `use_goal_id`, a Project topic refused),
  an equivalent topic reused past five higher-ranked matches elsewhere, a
  followed equivalent asked faster (`frequency_differs`) or slower/unspecified
  (`already_following`); a changed model or runtime configuration under the
  same Profile id refused without running, then a new card drafted and accepted; relation merge, split, no-op, refused end and budget.
- `apps/web/src/modules/information_center/__tests__/InformationCenterPage.test.tsx`
  (summary copy without Read, only http(s) Original links, paging, a quiet refresh keeping only the pages it
  re-verified when a later page fails and dropping everything when one is
  refused, Source choice and supply state),
  `apps/web/src/modules/conversation/__tests__/informationFollowCard.test.tsx`
  (card details in English and Chinese, unapplied frequency, similar topics kept
  separate, a chosen topic, outcome, refusals including a changed configuration) and
  `ProjectSupplySection.test.tsx` (states only, link to Materials, traceable
  note text) and `ProjectReadingPage.test.tsx` (why-here, origin request,
  failed topic check, supply state, private link not notable, chosen note sent
  as references only, stale choice refused and cleared after refresh).
- `apps/web/src/modules/information_center/__tests__/SourcesPanel.test.tsx`
  (owner-only account and settings, problem and duplicate hint, confirmed
  exclusion naming the shown change, Agent reason in history and undo, stale
  refusal, search, refused read clears the list).
- `apps/web/src/modules/information_center/__tests__/InformationNavigation.test.tsx`
  (choosing among several keepable origins, a precise refusal, a lost copy; the
  Project library and All Sources restricted to the Project with matching
  counts and no person-wide actions; follow examples and the request carried
  into topic creation).
- `apps/web/src/modules/information_center/__tests__/InformationDetail.test.tsx`
  (filters read from and written to the address; a result, then its follow, in
  one panel with whose/affects/may-do and one close back to the filtered list;
  a Source in one click, unavailable when the person's read no longer has it;
  another owner's Source view only; My follows narrowed by Project; a direct
  link to a result on another tab and later page read by key without an
  "unavailable" flash; a 503 retried versus a refusal; a follow detail waiting
  for its read). `ProjectInformation.test.tsx`: the Project tab's views read
  with the Project scope and an older `tab=library` link.
- `apps/web/src/modules/information_center/__tests__/LibraryPanel.test.tsx`
  (provenance, versions, capacity, re-collection hint; removal only after
  confirmation; a stale scope reconfirmed with the current group; backfill
  windows, next part and continue; per-Space export over the limit;
  server-side search).
- Browser: `information-library.browser.mjs` (en/zh-CN × dark/light × 390/1280:
  the tab in its parent page, comparison, backfill preview, confirmed removal)
  — also backfill's next part and the over-limit per-Space export — and
  `information-center.browser.mjs` (en/zh-CN × dark/light × 390/900/1280,
  including the next page, the Keep origin chooser, a filter in the address,
  the item, follow and Source details in place with Back to the filtered list,
  Read and Back restoring the open pages and scroll — also after a late re-read
  of a long list, in the Shell's scrolling main — a direct detail link read by
  key, follow examples, the Project supply section, and the Project's
  Information tab: its views, in-place detail, merged library search and scoped
  reads, and the older `tab=library` link) and
  `information-follow-card.browser.mjs` (the card in the Web personal Assistant
  panel, long request, both decisions; en/zh-CN, both themes, 390/1280).
